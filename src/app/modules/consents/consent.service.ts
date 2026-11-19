// P2-SUP-13 (CD-90, X53, BB-11/BB-14): customer consent and channel preference.
// Consent rows are append-only (support-and-risk.md, "Consent and channel
// preference"): a change is a new row, the latest row per (purpose, channel)
// is the current state, and no path edits or deletes a row.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import {
  CONSENT_CHANNELS,
  CONSENT_PURPOSES,
  CONSENT_WITHDRAWN,
  ConsentChannel,
  ConsentPurpose,
  ConsentSource,
  ConsentStatus,
  DEFAULT_PREFERRED_CHANNELS,
  PURPOSE_RULES,
  STATE_READ_LIMIT,
} from './consent.constants';

type Actor = { userId: string; role: string; ip?: string | null };
export type ConsentChange = { purpose: ConsentPurpose; channel: ConsentChannel; status: ConsentStatus };
type Row = {
  id: string;
  purpose: string;
  channel: string;
  status: string;
  source: string;
  recordedById?: string;
  recordedByRole?: string;
  createdAt: Date;
};
export type ContactContext = {
  /** Channel of the support case the customer opened (in_app, email, phone). */
  caseChannel?: string | null;
  /** A job of this customer; counts only while it is not final. */
  activeJobId?: string | null;
};

const CUSTOMER_ROLES = ['user', 'institute', 'rider'];
const FINAL_BOOKING_STATUSES = ['completed', 'cancelled'];

// ---- pure rules --------------------------------------------------------------

const keyOf = (purpose: string, channel: string) => `${purpose}:${channel}`;

/** Newest first: createdAt, then id (ObjectIds grow with time) as a tie-break. */
const newestFirst = (a: Row, b: Row) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Latest row per (purpose, channel). Older rows never override a newer one. */
export const latestByKey = (rows: Row[]): Map<string, Row> => {
  const out = new Map<string, Row>();
  for (const r of [...rows].sort(newestFirst)) {
    const k = keyOf(r.purpose, r.channel);
    if (!out.has(k)) out.set(k, r);
  }
  return out;
};

/** Current consent grid: every purpose x channel, defaults where nothing is recorded. */
export const consentGrid = (rows: Row[]) => {
  const latest = latestByKey(rows);
  return CONSENT_PURPOSES.flatMap(purpose =>
    CONSENT_CHANNELS.map(channel => {
      const r = latest.get(keyOf(purpose, channel));
      return r
        ? { purpose, channel, status: r.status as ConsentStatus, isDefault: false, at: r.createdAt, source: r.source }
        : {
            purpose,
            channel,
            status: (PURPOSE_RULES[purpose].defaultGranted ? 'granted' : 'withdrawn') as ConsentStatus,
            isDefault: true,
            at: null,
            source: null,
          };
    }),
  );
};

/**
 * May this purpose use this channel? Order: a reply on the case the customer
 * opened, on the channel they used (support contact); a transactional message
 * about an active job (service notifications); otherwise the latest recorded
 * choice, else the purpose default.
 */
export const decideContact = (
  purpose: ConsentPurpose,
  channel: ConsentChannel,
  latest: { status: string } | null,
  ctx: { caseChannel?: string | null; activeJob?: boolean } = {},
): { allowed: boolean; reason: string } => {
  const rule = PURPOSE_RULES[purpose];
  if (!rule) return { allowed: false, reason: 'unknown_purpose' };
  if (rule.caseReplyAllowed && ctx.caseChannel && ctx.caseChannel === channel) {
    return { allowed: true, reason: 'case_channel' };
  }
  if (rule.activeJobAllowed && ctx.activeJob) return { allowed: true, reason: 'active_job' };
  if (latest) return { allowed: latest.status === 'granted', reason: latest.status };
  return { allowed: rule.defaultGranted, reason: rule.defaultGranted ? 'default_granted' : 'default_withdrawn' };
};

// ---- reads -------------------------------------------------------------------

const readRows = (userId: string) =>
  prisma.consentRecord.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: STATE_READ_LIMIT,
  }) as Promise<Row[]>;

const readPreference = async (userId: string) => {
  const p = await prisma.contactPreference.findUnique({ where: { userId } });
  return {
    preferredChannels: (p?.preferredChannels?.length ? p.preferredChannels : DEFAULT_PREFERRED_CHANNELS) as ConsentChannel[],
    isDefault: !p?.preferredChannels?.length,
    updatedAt: p?.updatedAt ?? null,
  };
};

/** Current state (grid + preference). Used by the customer and by Customer 360. */
export const consentState = async (userId: string) => {
  const [rows, preference] = await Promise.all([readRows(userId), readPreference(userId)]);
  return { consents: consentGrid(rows), ...preference };
};

/** One page of history, newest first. Agent names are not shown to the customer. */
const history = async (userId: string, q: { page?: number; limit?: number }, forStaff: boolean) => {
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 20));
  const where = { userId };
  const [total, rows] = await Promise.all([
    prisma.consentRecord.count({ where }),
    prisma.consentRecord.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const data = rows.map(r => ({
    id: r.id,
    purpose: r.purpose,
    channel: r.channel,
    status: r.status,
    source: r.source,
    at: r.createdAt,
    recordedBy: r.recordedById === userId ? 'customer' : 'agent',
    ...(forStaff ? { recordedById: r.recordedById, recordedByRole: r.recordedByRole, reason: r.reason, caseId: r.caseId } : {}),
  }));
  return { data, meta: { page, limit, total } };
};

// ---- enforcement -------------------------------------------------------------

/**
 * P2-SUP-13 helper: may we contact this user for `purpose` on `channel`?
 * A deleted or unknown account is never contacted.
 */
export const contactDecision = async (
  userId: string,
  purpose: ConsentPurpose,
  channel: ConsentChannel,
  ctx: ContactContext = {},
) => {
  const user = await prisma.user.findFirst({ where: { id: userId, isDeleted: false }, select: { id: true } });
  if (!user) return { allowed: false, reason: 'no_account' };
  let activeJob = false;
  if (ctx.activeJobId && PURPOSE_RULES[purpose]?.activeJobAllowed) {
    const job = await prisma.booking.findFirst({
      where: {
        id: ctx.activeJobId,
        OR: [{ userId }, { riderId: userId }],
        status: { notIn: FINAL_BOOKING_STATUSES as never },
      },
      select: { id: true },
    });
    activeJob = !!job;
  }
  const latest = await prisma.consentRecord.findFirst({
    where: { userId, purpose, channel },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { status: true },
  });
  return decideContact(purpose, channel, latest, { caseChannel: ctx.caseChannel, activeJob });
};

export const canContact = async (
  userId: string,
  purpose: ConsentPurpose,
  channel: ConsentChannel,
  ctx: ContactContext = {},
): Promise<boolean> => (await contactDecision(userId, purpose, channel, ctx)).allowed;

/** 403 CONSENT_WITHDRAWN when the send is not allowed. */
export const assertCanContact = async (
  userId: string,
  purpose: ConsentPurpose,
  channel: ConsentChannel,
  ctx: ContactContext = {},
) => {
  const d = await contactDecision(userId, purpose, channel, ctx);
  if (!d.allowed) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      `The customer has not agreed to ${purpose.replace(/_/g, ' ')} by ${channel}`,
      '',
      CONSENT_WITHDRAWN,
    );
  }
};

// ---- writes ------------------------------------------------------------------

/**
 * Appends one row per change whose status differs from the current state
 * (no-op changes add nothing). Never updates or deletes a row.
 */
const appendChanges = async (
  userId: string,
  changes: ConsentChange[],
  meta: { source: ConsentSource; actor: Actor; reason?: string | null; caseId?: string | null },
) => {
  const current = new Map(consentGrid(await readRows(userId)).map(c => [keyOf(c.purpose, c.channel), c]));
  const seen = new Set<string>();
  const written: { purpose: string; channel: string; status: string }[] = [];
  for (const ch of changes) {
    const k = keyOf(ch.purpose, ch.channel);
    if (seen.has(k)) throw new AppError(httpStatus.BAD_REQUEST, `Duplicate change for ${ch.purpose} / ${ch.channel}`);
    seen.add(k);
    const now = current.get(k);
    if (now && !now.isDefault && now.status === ch.status) continue;
    await prisma.consentRecord.create({
      data: {
        userId,
        purpose: ch.purpose,
        channel: ch.channel,
        status: ch.status,
        source: meta.source,
        recordedById: meta.actor.userId,
        recordedByRole: meta.actor.role,
        reason: meta.reason ?? null,
        caseId: meta.caseId ?? null,
      },
    });
    written.push({ purpose: ch.purpose, channel: ch.channel, status: ch.status });
  }
  return written;
};

const setPreference = async (userId: string, channels: ConsentChannel[], source: ConsentSource, actor: Actor) => {
  const unique = [...new Set(channels)];
  const before = await prisma.contactPreference.findUnique({ where: { userId } });
  await prisma.contactPreference.upsert({
    where: { userId },
    create: { userId, preferredChannels: unique, source, updatedById: actor.userId },
    update: { preferredChannels: unique, source, updatedById: actor.userId },
  });
  return { before: before?.preferredChannels ?? null, after: unique };
};

/** The signed-in customer changes their own consents and preference (source app). */
const updateMine = async (
  actor: Actor,
  input: { consents?: ConsentChange[]; preferredChannels?: ConsentChannel[] },
) => {
  if (!CUSTOMER_ROLES.includes(actor.role)) throw new AppError(httpStatus.FORBIDDEN, 'Not allowed');
  const written = await appendChanges(actor.userId, input.consents ?? [], { source: 'app', actor });
  const pref = input.preferredChannels ? await setPreference(actor.userId, input.preferredChannels, 'app', actor) : null;
  if (written.length || pref) {
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'consent.update',
      entityType: 'user',
      entityId: actor.userId,
      before: pref ? { preferredChannels: pref.before } : null,
      after: { changes: written, ...(pref ? { preferredChannels: pref.after } : {}) },
      ip: actor.ip,
    });
  }
  return consentState(actor.userId);
};

/**
 * An agent records a consent the customer gave or withdrew on a call or by
 * email. Tied to one of the customer's support cases (zone scope of the case),
 * reason required, always audited.
 */
const recordByAgent = async (
  userId: string,
  input: {
    caseId: string;
    source: 'agent_call' | 'email';
    reason: string;
    consents?: ConsentChange[];
    preferredChannels?: ConsentChannel[];
  },
  actor: Actor,
  access: Access,
) => {
  if (!input.consents?.length && !input.preferredChannels) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Nothing to record');
  }
  const user = await prisma.user.findFirst({
    where: { id: userId, isDeleted: false, role: { in: CUSTOMER_ROLES as never } },
    select: { id: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'Customer not found');
  const c = await prisma.supportCase.findUnique({
    where: { id: input.caseId },
    select: { id: true, requesterId: true, zoneId: true },
  });
  if (!c || c.requesterId !== userId) {
    throw new AppError(httpStatus.BAD_REQUEST, "The case is not one of this customer's cases");
  }
  if (c.zoneId) accessHelpers.assertZoneAccess(access, c.zoneId);

  const written = await appendChanges(userId, input.consents ?? [], {
    source: input.source,
    actor,
    reason: input.reason,
    caseId: c.id,
  });
  const pref = input.preferredChannels
    ? await setPreference(userId, input.preferredChannels, input.source, actor)
    : null;
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'consent.record_by_agent',
    entityType: 'user',
    entityId: userId,
    before: pref ? { preferredChannels: pref.before } : null,
    after: {
      caseId: c.id,
      source: input.source,
      changes: written,
      ...(pref ? { preferredChannels: pref.after } : {}),
    },
    reason: input.reason,
    ip: actor.ip,
  });
  return consentState(userId);
};

export const consentServices = {
  consentState,
  history,
  updateMine,
  recordByAgent,
  canContact,
  assertCanContact,
  contactDecision,
};
