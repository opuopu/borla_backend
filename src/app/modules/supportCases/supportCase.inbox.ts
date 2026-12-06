// P2-SUP-3: support inbox. Email out and in, call notes, one list across channels
// (support-and-risk.md, "Support inbox"). Provider-agnostic: inbound mail arrives
// as JSON on a webhook protected by a shared secret.
import { phoneLookupValues } from '../../utils/phone';
import { timingSafeEqual } from 'node:crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { sendEmail } from '../../utils/mailSender';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { autoAssignSafe } from './supportCase.assign';
import { CASE_EVENT } from './supportCase.constants';
import { detectDuplicatesSafe } from './supportCase.merge';
import { detectRepeatContactSafe } from './supportCase.followUp.service';
import { acknowledgeOutOfHours, markFirstResponse } from './supportCase.response';
import { maskedPhone } from '../person360/person360.masking';
import { assertCanContact } from '../consents/consent.service';
import {
  addEvent,
  initialDue,
  loadCase,
  newCaseNumber,
  supportCaseServices,
} from './supportCase.service';

type Actor = { userId: string; role: string; ip?: string | null };

// ---- pure helpers ------------------------------------------------------------

const TAG_RE = /\[BB-(SC-\d{6}-[A-F0-9]{6})\]/i;

/** Case number of a `[BB-<caseNumber>]` tag in a subject, upper-cased, or null. */
export const extractCaseTag = (subject: string): string | null => {
  const m = TAG_RE.exec(subject ?? '');
  return m ? m[1].toUpperCase() : null;
};

export const caseTag = (caseNumber: string) => `[BB-${caseNumber}]`;

/** Lower-cased address of `Name <a@b.c>` or `a@b.c`; null when it is not an address. */
export const parseAddress = (from: string): string | null => {
  const m = /<([^<>\s]+)>\s*$/.exec(from.trim());
  const addr = (m ? m[1] : from.trim()).toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr) ? addr : null;
};

/** Constant-time comparison of the inbound secret; false when either side is empty. */
export const secretMatches = (given: unknown, expected: string | undefined): boolean => {
  if (!expected || typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * SEC-FIX-8: true only when the provider's Authentication-Results verdict shows both
 * SPF and DKIM passed. An absent or partial verdict is "not verified".
 */
export const senderVerified = (authResults?: string | null): boolean =>
  !!authResults && /\bspf=pass\b/i.test(authResults) && /\bdkim=pass\b/i.test(authResults);

const preview = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 140);
const escapeHtml = (t: string) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const touch = (caseId: string, text: string, inbound: boolean, at = new Date()) =>
  prisma.supportCase.updateMany({
    where: { id: caseId },
    data: {
      lastMessageAt: at,
      lastMessagePreview: preview(text),
      ...(inbound ? { lastInboundAt: at } : {}),
    },
  });

const audited = (actor: Actor, access: Access, action: string, caseId: string, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_case',
    entityId: caseId,
    before: null,
    after,
    ip: actor.ip,
  });

// ---- email out ---------------------------------------------------------------

const sendCaseEmail = async (
  id: string,
  input: { body: string; templateId?: string },
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(id, access);
  if (c.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
  let to = c.requesterEmail;
  if (!to && c.requesterId) {
    const u = await prisma.user.findFirst({ where: { id: c.requesterId }, select: { email: true } });
    to = u?.email ?? null;
  }
  if (!to) throw new AppError(httpStatus.BAD_REQUEST, 'The customer has no email address');
  // P2-SUP-13: a reply on a case the customer opened by email is allowed; on any
  // other case the customer's support-contact consent for email decides (403
  // CONSENT_WITHDRAWN). Guest cases have no account and came in by email or phone.
  if (c.requesterId) {
    await assertCanContact(c.requesterId, 'support_contact', 'email', { caseChannel: c.channel });
  }

  const from = String(await getSetting('support.email'));
  const subject = `${caseTag(c.caseNumber)} Re: ${c.subject}`;
  try {
    await sendEmail(to, subject, `<div style="white-space:pre-wrap">${escapeHtml(input.body)}</div>`, from);
  } catch (e) {
    console.error('Support email not sent:', (e as Error)?.message);
    throw new AppError(httpStatus.BAD_GATEWAY, 'Email could not be sent');
  }
  const event = await addEvent(id, CASE_EVENT.emailOut, actor, input.body, {
    to,
    subject,
    templateId: input.templateId ?? null,
  });
  await touch(id, input.body, false);
  await markFirstResponse({ caseId: id }, 'email');
  // The audit row carries no mail text.
  await audited(actor, access, 'support.case_email', id, { eventId: event.id });
  return event;
};

// ---- email in ----------------------------------------------------------------

const inboundEmail = async (input: {
  from: string;
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  authenticationResults?: string;
}) => {
  const sender = parseAddress(input.from);
  if (!sender) throw new AppError(httpStatus.BAD_REQUEST, 'Invalid sender address');

  const dup = await prisma.supportCaseEvent.findFirst({
    where: { messageId: input.messageId },
    select: { id: true, caseId: true },
  });
  if (dup) return { duplicate: true, caseId: dup.caseId };

  const meta = { from: sender, subject: input.subject, inReplyTo: input.inReplyTo ?? null };
  const tagged = extractCaseTag(input.subject);
  if (tagged) {
    let c = await prisma.supportCase.findUnique({ where: { caseNumber: tagged } });
    // P2-SUP-11: a merged case number resolves to the case it was merged into.
    for (let hops = 0; c?.mergedIntoId && hops < 5; hops++) {
      c = await prisma.supportCase.findUnique({ where: { id: c.mergedIntoId } });
    }
    // A closed case is final: a late reply opens a fresh case instead.
    // SEC-FIX-8: the From header is spoofable, so a tagged reply is appended only when the
    // sender is the case's requester; any other sender starts a fresh case below.
    let senderIsRequester = false;
    if (c && c.status !== 'closed') {
      let requesterEmail = c.requesterEmail?.trim().toLowerCase() ?? null;
      if (!requesterEmail && c.requesterId) {
        const u = await prisma.user.findFirst({ where: { id: c.requesterId }, select: { email: true } });
        requesterEmail = u?.email?.trim().toLowerCase() ?? null;
      }
      senderIsRequester = !!requesterEmail && requesterEmail === sender;
      if (!senderIsRequester) {
        console.warn('Inbound email with a case tag from a non-requester sender; opening a new case');
      }
    }
    if (c && c.status !== 'closed' && senderIsRequester) {
      await addEvent(c.id, CASE_EVENT.emailIn, null, input.text, meta, input.messageId);
      await touch(c.id, input.text, true);
      return { duplicate: false, caseId: c.id, created: false };
    }
  }

  // SEC-FIX-8: link to an account only on a passed SPF + DKIM verdict from the provider.
  const user = senderVerified(input.authenticationResults)
    ? await prisma.user.findFirst({
        where: { email: { equals: sender, mode: 'insensitive' }, isDeleted: false },
        select: { id: true, role: true, zoneId: true },
      })
    : null;
  const subject = input.subject.replace(TAG_RE, '').trim().slice(0, 200) || '(no subject)';
  const now = new Date();
  const created = await prisma.supportCase.create({
    data: {
      ...(await initialDue(now)),
      caseNumber: newCaseNumber(),
      channel: 'email',
      requesterId: user?.id ?? null,
      requesterRole: user?.role ?? 'guest',
      requesterEmail: sender,
      zoneId: user?.zoneId ?? null,
      category: 'other',
      subject,
    },
  });
  await addEvent(created.id, CASE_EVENT.created, null, undefined, { category: 'other', channel: 'email' });
  await addEvent(created.id, CASE_EVENT.emailIn, null, input.text, meta, input.messageId);
  await touch(created.id, input.text, true, now);
  await acknowledgeOutOfHours({ id: created.id, caseNumber: created.caseNumber, requesterId: user?.id ?? null }, now);
  await autoAssignSafe(created.id);
  await detectDuplicatesSafe(created.id);
  await detectRepeatContactSafe(created.id, 'new'); // P2-SUP-14
  return { duplicate: false, caseId: created.id, created: true };
};

// ---- calls -------------------------------------------------------------------

const logCall = async (
  input: { phone: string; direction: 'in' | 'out'; durationSeconds: number; summary: string; caseId?: string },
  actor: Actor,
  access: Access,
) => {
  const data = { phone: input.phone, direction: input.direction, durationSeconds: input.durationSeconds };
  const kind = input.direction === 'in' ? CASE_EVENT.callIn : CASE_EVENT.callOut;
  let caseId = input.caseId;
  let created = false;

  if (caseId) {
    const c = await loadCase(caseId, access);
    if (c.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
  } else {
    const user = await prisma.user.findFirst({
      // E2E-13: any spelling of the caller's number finds the account.
      where: { phoneNumber: { in: phoneLookupValues(input.phone) }, isDeleted: false },
      select: { id: true, role: true, zoneId: true, email: true },
    });
    const now = new Date();
    const c = await prisma.supportCase.create({
      data: {
        ...(await initialDue(now)),
        caseNumber: newCaseNumber(),
        channel: 'phone',
        requesterId: user?.id ?? null,
        requesterRole: user?.role ?? 'guest',
        requesterPhone: input.phone,
        requesterEmail: user?.email ?? null,
        zoneId: user?.zoneId ?? null,
        category: 'other',
        // P2-SUP-8: the subject never carries the full number.
        subject: `${input.direction === 'in' ? 'Call from' : 'Call to'} ${maskedPhone(input.phone)}`,
      },
    });
    caseId = c.id;
    created = true;
    await addEvent(c.id, CASE_EVENT.created, actor, undefined, { category: 'other', channel: 'phone' });
    await autoAssignSafe(c.id);
    await detectDuplicatesSafe(c.id);
    await detectRepeatContactSafe(c.id, 'new'); // P2-SUP-14
  }

  const event = await addEvent(caseId, kind, actor, input.summary, data);
  await touch(caseId, input.summary, input.direction === 'in');
  await markFirstResponse({ caseId }, 'call');
  await audited(actor, access, 'support.case_call', caseId, { eventId: event.id, direction: input.direction });
  return { caseId, created, event };
};

// ---- inbox -------------------------------------------------------------------

const UNREAD_KINDS = [CASE_EVENT.emailIn, CASE_EVENT.callIn];

const inbox = async (
  q: { channel?: string; status?: string; slaState?: string; assigneeId?: string; page?: number; limit?: number },
  access: Access,
) => {
  const r = await supportCaseServices.listCases({ ...q, inboxOrder: true }, access);
  const data = await Promise.all(
    r.data.map(async c => {
      const since = c.staffReadAt ?? new Date(0);
      let lastMessage: { text: string | null; at: Date; fromCustomer: boolean } | null = null;
      let unread = 0;
      if (c.channel === 'in_app' && c.chatId) {
        const [last, count] = await Promise.all([
          prisma.messages.findFirst({
            where: { chatId: c.chatId },
            orderBy: { createdAt: 'desc' },
            select: { text: true, createdAt: true, senderId: true },
          }),
          c.requesterId
            ? prisma.messages.count({ where: { chatId: c.chatId, senderId: c.requesterId, createdAt: { gt: since } } })
            : Promise.resolve(0),
        ]);
        if (last) {
          lastMessage = {
            text: last.text ? preview(last.text) : null,
            at: last.createdAt,
            fromCustomer: last.senderId === c.requesterId,
          };
        }
        unread = count;
      } else {
        unread = await prisma.supportCaseEvent.count({
          where: { caseId: c.id, kind: { in: UNREAD_KINDS }, createdAt: { gt: since } },
        });
        if (c.lastMessageAt) {
          lastMessage = {
            text: c.lastMessagePreview ?? null,
            at: c.lastMessageAt,
            fromCustomer: !!c.lastInboundAt && c.lastInboundAt.getTime() === c.lastMessageAt.getTime(),
          };
        }
      }
      return { ...c, lastMessage, unread };
    }),
  );
  return { data, meta: r.meta };
};

export const supportInboxServices = {
  sendCaseEmail,
  inboundEmail,
  logCall,
  inbox,
};
