import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { describeError } from '../../utils/safeLog';
import { CASE_EVENT, OPEN_STATUSES } from './supportCase.constants';
import { canReassign } from './supportCase.assign';
import { linkedJobIdsOf } from './supportCase.masking';
import { MAX_LINKED_CASES, MAX_LINKED_JOBS } from './supportCase.pickup';
import { isSafetyCase, reviewRequired } from './supportCase.safety';
import { addEvent, loadCase, zoneWhere } from './supportCase.service';
import { cxSupervisors } from './supportCase.tasks.service';

// P2-SUP-11 (CD-90, BB-12): duplicate-case detection and controlled merge with provenance.
// Detection only stores suggestions. A merge is a decision by the CX Supervisor or an
// Operations Manager (an agent proposes). Nothing is deleted or moved: the secondary is
// closed with `mergedIntoId`, and the primary shows its events, chat reference, jobs
// and breaches with the source case number, who, when and why.

type Actor = { userId: string; role: string; ip?: string | null };

export const DEFAULT_WINDOW_HOURS = 72;
export const DUPLICATE_STATUS = {
  suggested: 'suggested',
  proposed: 'proposed',
  dismissed: 'dismissed',
  merged: 'merged',
} as const;
export const DUPLICATE_REASON = { sameJob: 'same_job', sameCategory: 'same_category', manual: 'manual' } as const;

export type MergeCase = {
  id: string;
  status: string;
  category: string;
  createdAt: Date;
  requesterId?: string | null;
  requesterEmail?: string | null;
  requesterPhone?: string | null;
  bookingId?: string | null;
  bookingIds?: string[] | null;
  mergedIntoId?: string | null;
};

// ---- pure rules --------------------------------------------------------------------

const normEmail = (e?: string | null) => e?.trim().toLowerCase() || null;
const normPhone = (p?: string | null) => p?.replace(/\s+/g, '') || null;

/**
 * Same customer: the same account, or (when neither case has an account) the same
 * email or phone. A guest case never matches an account case: uncertain matches are
 * not merged (CD-86).
 */
export const sameCustomer = (a: MergeCase, b: MergeCase) => {
  if (a.requesterId && b.requesterId) return a.requesterId === b.requesterId;
  if (a.requesterId || b.requesterId) return false;
  const [ea, eb] = [normEmail(a.requesterEmail), normEmail(b.requesterEmail)];
  const [pa, pb] = [normPhone(a.requesterPhone), normPhone(b.requesterPhone)];
  return (!!ea && ea === eb) || (!!pa && pa === pb);
};

export const pairKeyOf = (a: string, b: string) => [a, b].sort().join(':');

/** Why two cases look like duplicates; null when they do not. Safety never mixes with other cases. */
export const evaluatePair = (a: MergeCase, b: MergeCase, windowHours = DEFAULT_WINDOW_HOURS) => {
  if (a.id === b.id) return null;
  if (!OPEN_STATUSES.includes(a.status as never) || !OPEN_STATUSES.includes(b.status as never)) return null;
  if (a.mergedIntoId || b.mergedIntoId) return null;
  if (isSafetyCase(a) !== isSafetyCase(b)) return null;
  if (!sameCustomer(a, b)) return null;
  const reasons: string[] = [];
  const jobsB = new Set(linkedJobIdsOf(b));
  if (linkedJobIdsOf(a).some(j => jobsB.has(j))) reasons.push(DUPLICATE_REASON.sameJob);
  const gapMs = Math.abs(new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  if (a.category === b.category && gapMs <= windowHours * 3_600_000) reasons.push(DUPLICATE_REASON.sameCategory);
  return reasons.length ? reasons : null;
};

/** The merge guards; a message and a code, or null when the pair may be merged. */
export const mergeBlock = (primary: MergeCase, secondary: MergeCase) => {
  if (primary.id === secondary.id) return { code: 'MERGE_SAME_CASE', message: 'A case cannot be merged into itself' };
  if (primary.mergedIntoId || secondary.mergedIntoId) {
    return { code: 'CASE_ALREADY_MERGED', message: 'One of the cases is already merged into another case' };
  }
  if (!OPEN_STATUSES.includes(primary.status as never) || !OPEN_STATUSES.includes(secondary.status as never)) {
    return { code: 'CASE_NOT_OPEN', message: 'Only open cases can be merged; reopen a resolved case first' };
  }
  if (isSafetyCase(primary) !== isSafetyCase(secondary)) {
    return { code: 'MERGE_SAFETY_MISMATCH', message: 'A safety case is never merged with a non-safety case' };
  }
  if (!sameCustomer(primary, secondary)) {
    return { code: 'MERGE_DIFFERENT_CUSTOMER', message: 'Cases of different customers cannot be merged' };
  }
  return null;
};

const assertMergeable = (primary: MergeCase, secondary: MergeCase) => {
  const block = mergeBlock(primary, secondary);
  if (!block) return;
  const status = block.code === 'CASE_ALREADY_MERGED' ? httpStatus.CONFLICT : httpStatus.BAD_REQUEST;
  throw new AppError(status, block.message, '', block.code);
};

/** Merging is a CX Supervisor / Operations Manager decision (as for reassignment); never the Founder. */
export const canMergeCases = (access: Access) => canReassign(access);

const windowHours = async () => {
  try {
    const v = Number(await getSetting('support.duplicate.windowHours'));
    return v > 0 ? v : DEFAULT_WINDOW_HOURS;
  } catch (e) {
    console.error('Duplicate window not read:', describeError(e));
    return DEFAULT_WINDOW_HOURS;
  }
};

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

// ---- detection ---------------------------------------------------------------------

/** Find open duplicates of a case and store a suggestion for each new pair. Never merges. */
export const detectDuplicates = async (caseId: string) => {
  const c = await prisma.supportCase.findUnique({ where: { id: caseId } });
  if (!c || !OPEN_STATUSES.includes(c.status as never) || c.mergedIntoId) return [];

  const who: Record<string, unknown>[] = [];
  if (c.requesterId) who.push({ requesterId: c.requesterId });
  else {
    const email = normEmail(c.requesterEmail);
    const phone = normPhone(c.requesterPhone);
    if (email) who.push({ requesterEmail: { equals: email, mode: 'insensitive' } });
    if (phone) who.push({ requesterPhone: phone });
  }
  if (!who.length) return [];

  const hours = await windowHours();
  const candidates = await prisma.supportCase.findMany({
    where: { id: { not: c.id }, status: { in: OPEN_STATUSES }, OR: who as never },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  const found: { other: (typeof candidates)[number]; reasons: string[]; created: boolean }[] = [];
  for (const other of candidates) {
    const reasons = evaluatePair(c, other, hours);
    if (!reasons) continue;
    const pairKey = pairKeyOf(c.id, other.id);
    const existing = await prisma.supportCaseDuplicate.findUnique({ where: { pairKey } });
    if (existing) {
      found.push({ other, reasons, created: false });
      continue;
    }
    try {
      await prisma.supportCaseDuplicate.create({
        data: { pairKey, caseId: c.id, otherCaseId: other.id, reasons },
      });
      found.push({ other, reasons, created: true });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // a concurrent detection stored it first
    }
  }

  const fresh = found.filter(f => f.created);
  if (fresh.length) {
    await addEvent(c.id, CASE_EVENT.duplicateSuggested, null, undefined, {
      candidates: fresh.map(f => ({ caseId: f.other.id, caseNumber: f.other.caseNumber, reasons: f.reasons })),
    });
  }
  return found;
};

/** Best effort at case open: a failed detection never fails the case. */
export const detectDuplicatesSafe = async (caseId: string) => {
  try {
    await detectDuplicates(caseId);
  } catch (e) {
    console.error('Duplicate detection failed:', describeError(e));
  }
};

const listDuplicates = async (caseId: string, access: Access) => {
  await loadCase(caseId, access);
  const rows = await prisma.supportCaseDuplicate.findMany({
    where: {
      OR: [{ caseId }, { otherCaseId: caseId }],
      status: { in: [DUPLICATE_STATUS.suggested, DUPLICATE_STATUS.proposed] },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  const otherIds = rows.map(r => (r.caseId === caseId ? r.otherCaseId : r.caseId));
  const others = otherIds.length
    ? await prisma.supportCase.findMany({
        where: { id: { in: otherIds }, status: { in: OPEN_STATUSES }, ...zoneWhere(access) },
        select: {
          id: true, caseNumber: true, status: true, category: true, priority: true, subject: true,
          createdAt: true, assigneeId: true, bookingId: true, bookingIds: true,
        },
      })
    : [];
  const duplicates = rows
    .map(r => {
      const otherId = r.caseId === caseId ? r.otherCaseId : r.caseId;
      const other = others.find(o => o.id === otherId);
      if (!other) return null; // closed, merged or outside the reader's zones
      return {
        id: r.id,
        status: r.status,
        reasons: r.reasons,
        suggestedAt: r.createdAt,
        proposal:
          r.status === DUPLICATE_STATUS.proposed
            ? {
                primaryCaseId: r.proposedPrimaryId,
                reason: r.proposedReason,
                proposedById: r.proposedById,
                proposedAt: r.proposedAt,
              }
            : null,
        case: { ...other, linkedJobIds: linkedJobIdsOf(other) },
      };
    })
    .filter(Boolean);
  return { caseId, canMerge: await canMergeCases(access), duplicates };
};

const detectOnDemand = async (caseId: string, access: Access) => {
  await loadCase(caseId, access);
  await detectDuplicates(caseId);
  return listDuplicates(caseId, access);
};

const dismiss = async (caseId: string, dupId: string, actor: Actor, access: Access) => {
  await loadCase(caseId, access);
  const row = await prisma.supportCaseDuplicate.findUnique({ where: { id: dupId } });
  if (!row || (row.caseId !== caseId && row.otherCaseId !== caseId)) {
    throw new AppError(httpStatus.NOT_FOUND, 'Duplicate suggestion not found');
  }
  if (row.status === DUPLICATE_STATUS.proposed && !(await canMergeCases(access))) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'A merge proposal is answered by the CX Supervisor or an Operations Manager',
      '',
      'MERGE_NOT_ALLOWED',
    );
  }
  if (row.status !== DUPLICATE_STATUS.suggested && row.status !== DUPLICATE_STATUS.proposed) {
    throw new AppError(httpStatus.CONFLICT, `Suggestion is already ${row.status}`);
  }
  const res = await prisma.supportCaseDuplicate.updateMany({
    where: { id: dupId, status: row.status },
    data: { status: DUPLICATE_STATUS.dismissed, decidedById: actor.userId, decidedAt: new Date() },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Suggestion changed at the same time; reload');
  await addEvent(caseId, CASE_EVENT.duplicateDismissed, actor, undefined, { duplicateId: dupId });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.case_duplicate_dismiss',
    entityType: 'support_case',
    entityId: caseId,
    before: { status: row.status },
    after: { status: DUPLICATE_STATUS.dismissed },
    ip: actor.ip ?? null,
  });
  return { id: dupId, status: DUPLICATE_STATUS.dismissed };
};

// ---- propose and merge -------------------------------------------------------------

type PairInput = { primaryCaseId: string; secondaryCaseId: string; reason: string };

const loadPair = async (input: PairInput, access: Access) => {
  if (input.primaryCaseId === input.secondaryCaseId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A case cannot be merged into itself', '', 'MERGE_SAME_CASE');
  }
  const primary = await loadCase(input.primaryCaseId, access);
  const secondary = await loadCase(input.secondaryCaseId, access);
  return { primary, secondary };
};

/** An agent proposes; the supervisor decides. Stored on the pair's suggestion row. */
const proposeMerge = async (input: PairInput, actor: Actor, access: Access) => {
  const { primary, secondary } = await loadPair(input, access);
  assertMergeable(primary, secondary);
  const pairKey = pairKeyOf(primary.id, secondary.id);
  const proposal = {
    status: DUPLICATE_STATUS.proposed,
    proposedById: actor.userId,
    proposedPrimaryId: primary.id,
    proposedReason: input.reason,
    proposedAt: new Date(),
  };
  const existing = await prisma.supportCaseDuplicate.findUnique({ where: { pairKey } });
  const row = existing
    ? await prisma.supportCaseDuplicate.update({ where: { id: existing.id }, data: proposal })
    : await prisma.supportCaseDuplicate.create({
        data: {
          pairKey,
          caseId: secondary.id,
          otherCaseId: primary.id,
          reasons: evaluatePair(primary, secondary, await windowHours()) ?? [DUPLICATE_REASON.manual],
          ...proposal,
        },
      });
  const data = {
    primaryCaseId: primary.id,
    primaryCaseNumber: primary.caseNumber,
    secondaryCaseId: secondary.id,
    secondaryCaseNumber: secondary.caseNumber,
  };
  await addEvent(primary.id, CASE_EVENT.mergeProposed, actor, input.reason, data);
  await addEvent(secondary.id, CASE_EVENT.mergeProposed, actor, input.reason, data);
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.case_merge_propose',
    entityType: 'support_case',
    entityId: primary.id,
    before: null,
    after: { secondaryCaseId: secondary.id, duplicateId: row.id },
    ip: actor.ip ?? null,
  });
  try {
    const to = await cxSupervisors();
    if (to.length) {
      await notificationService.createNotificationForUsers(to, {
        type: 'support_merge_proposed',
        title: 'Case merge proposed',
        message: `Merge of ${secondary.caseNumber} into ${primary.caseNumber} was proposed.`,
        data: { primaryCaseId: primary.id, secondaryCaseId: secondary.id },
      } as never);
    }
  } catch (e) {
    console.error('Merge proposal notification failed:', describeError(e));
  }
  return { id: row.id, status: row.status, ...data };
};

/**
 * The merge itself (CX Supervisor / Operations Manager). The secondary is claimed with a
 * conditional update (a double merge loses with 409), closed, and pointed at the primary.
 * The primary keeps its own status and deadlines.
 */
const mergeCases = async (input: PairInput, actor: Actor, access: Access) => {
  if (!(await canMergeCases(access))) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only the CX Supervisor or an Operations Manager can merge cases; propose the merge instead',
      '',
      'MERGE_NOT_ALLOWED',
    );
  }
  const { primary, secondary } = await loadPair(input, access);
  assertMergeable(primary, secondary);

  const primaryJobs = new Set(linkedJobIdsOf(primary));
  const newJobs = linkedJobIdsOf(secondary).filter(j => !primaryJobs.has(j));
  if (primaryJobs.size + newJobs.length > MAX_LINKED_JOBS) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `The merged case would link more than ${MAX_LINKED_JOBS} jobs`,
      '',
      'MERGE_TOO_MANY_JOBS',
    );
  }
  const room = Math.max(MAX_LINKED_CASES - (primary.linkedCaseIds ?? []).length, 0);
  const newLinks = (secondary.linkedCaseIds ?? [])
    .filter(x => x !== primary.id && x !== secondary.id && !(primary.linkedCaseIds ?? []).includes(x))
    .slice(0, room);

  const now = new Date();
  const claim = await prisma.supportCase.updateMany({
    where: { id: secondary.id, AND: [unset('mergedIntoId')], status: secondary.status },
    data: {
      status: 'closed',
      closedAt: now,
      pausedAt: null,
      acceptDueAt: null,
      mergedIntoId: primary.id,
      mergedAt: now,
      mergedById: actor.userId,
      mergeReason: input.reason,
    },
  });
  if (claim.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');

  // A serious safety case keeps its review rule: the merged case needs a review before it closes.
  const safetyCarry = isSafetyCase(secondary) && secondary.serious;
  const primaryUpdate = await prisma.supportCase.updateMany({
    where: { id: primary.id, AND: [unset('mergedIntoId')], status: { in: OPEN_STATUSES } },
    data: {
      ...(newJobs.length ? { bookingIds: { push: newJobs } } : {}),
      ...(newLinks.length ? { linkedCaseIds: { push: newLinks } } : {}),
      mergedFromIds: { push: secondary.id },
      ...(safetyCarry ? { serious: true } : {}),
      ...(safetyCarry && reviewRequired(secondary)
        ? { reviewedAt: null, reviewedById: null, reviewNote: null }
        : {}),
      ...(isSafetyCase(secondary) && !primary.emergencyId && secondary.emergencyId
        ? { emergencyId: secondary.emergencyId }
        : {}),
    },
  });
  if (primaryUpdate.count !== 1) {
    // The primary changed under us (closed or merged): undo the claim so nothing is half merged.
    await prisma.supportCase.updateMany({
      where: { id: secondary.id, mergedIntoId: primary.id },
      data: {
        status: secondary.status,
        closedAt: null,
        mergedIntoId: null,
        mergedAt: null,
        mergedById: null,
        mergeReason: null,
      },
    });
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
  if (isSafetyCase(secondary) && secondary.emergencyId) {
    await prisma.emergencySupport.updateMany({
      where: { caseId: secondary.id },
      data: { caseId: primary.id },
    });
  }

  await addEvent(primary.id, CASE_EVENT.merged, actor, input.reason, {
    fromCaseId: secondary.id,
    fromCaseNumber: secondary.caseNumber,
    mergedById: actor.userId,
    mergedAt: now,
    reason: input.reason,
    jobIds: newJobs,
    chatId: secondary.chatId ?? null,
    // The secondary's SLA history is kept here; the primary keeps its own deadlines.
    secondarySla: {
      status: secondary.status,
      priority: secondary.priority,
      firstResponseDueAt: secondary.firstResponseDueAt,
      resolutionDueAt: secondary.resolutionDueAt,
      firstResponseBreachedAt: secondary.firstResponseBreachedAt,
      resolutionBreachedAt: secondary.resolutionBreachedAt,
      pastResolutionBreaches: secondary.pastResolutionBreaches ?? [],
    },
  });
  await addEvent(secondary.id, CASE_EVENT.mergedInto, actor, input.reason, {
    intoCaseId: primary.id,
    intoCaseNumber: primary.caseNumber,
  });
  await prisma.supportCaseDuplicate.updateMany({
    where: { pairKey: pairKeyOf(primary.id, secondary.id) },
    data: { status: DUPLICATE_STATUS.merged, decidedById: actor.userId, decidedAt: now },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.case_merge',
    entityType: 'support_case',
    entityId: primary.id,
    before: { primaryStatus: primary.status, secondaryCaseId: secondary.id, secondaryStatus: secondary.status },
    after: { mergedFromCaseId: secondary.id, jobIds: newJobs, reason: input.reason },
    ip: actor.ip ?? null,
  });

  if (secondary.assigneeId && secondary.assigneeId !== actor.userId) {
    try {
      await notificationService.createNotificationForUsers([secondary.assigneeId], {
        type: 'support_case_merged',
        title: 'Case merged',
        message: `Case ${secondary.caseNumber} was merged into ${primary.caseNumber}.`,
        data: { primaryCaseId: primary.id, secondaryCaseId: secondary.id },
      } as never);
    } catch (e) {
      console.error('Merge notification failed:', describeError(e));
    }
  }
  return {
    primaryCaseId: primary.id,
    primaryCaseNumber: primary.caseNumber,
    secondaryCaseId: secondary.id,
    secondaryCaseNumber: secondary.caseNumber,
    jobsAdded: newJobs,
    mergedAt: now,
  };
};

// ---- reading -----------------------------------------------------------------------

/** A case number resolves to the case it was merged into (follows the chain). */
const resolveCaseNumber = async (caseNumber: string, access: Access) => {
  const first = await prisma.supportCase.findUnique({ where: { caseNumber } });
  if (!first) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  let c: typeof first = first;
  for (let hops = 0; c.mergedIntoId && hops < 5; hops++) {
    const next: typeof first | null = await prisma.supportCase.findUnique({ where: { id: c.mergedIntoId } });
    if (!next) break;
    c = next;
  }
  const target = await loadCase(c.id, access);
  return {
    requestedCaseNumber: caseNumber,
    caseId: target.id,
    caseNumber: target.caseNumber,
    status: target.status,
    merged: target.caseNumber !== caseNumber,
  };
};

/** Where a merged secondary went (also used for the customer's own case view). */
export const mergedIntoOf = async (mergedIntoId?: string | null) => {
  if (!mergedIntoId) return null;
  const into = await prisma.supportCase.findUnique({
    where: { id: mergedIntoId },
    select: { id: true, caseNumber: true },
  });
  return into ? { id: into.id, caseNumber: into.caseNumber } : null;
};

const ORIGIN_EVENT_LIMIT = 500;

/**
 * What the primary shows about the cases merged into it: a provenance list (source case,
 * who, when, why, its chat and jobs) and the secondaries' events tagged with their origin.
 * Reads only; the secondary rows and their chats stay where they are.
 */
export const mergedViewOf = async (c: { mergedIntoId?: string | null; mergedFromIds?: string[] | null }) => {
  if (c.mergedIntoId) {
    return { mergedInto: await mergedIntoOf(c.mergedIntoId), mergedCases: [], originEvents: [] };
  }
  const ids = c.mergedFromIds ?? [];
  if (!ids.length) return { mergedInto: null, mergedCases: [], originEvents: [] };
  const [secondaries, events] = await Promise.all([
    prisma.supportCase.findMany({ where: { id: { in: ids } } }),
    prisma.supportCaseEvent.findMany({
      where: { caseId: { in: ids } },
      orderBy: { createdAt: 'asc' },
      take: ORIGIN_EVENT_LIMIT,
    }),
  ]);
  const numberOf = new Map(secondaries.map(s => [s.id, s.caseNumber]));
  return {
    mergedInto: null,
    mergedCases: secondaries.map(s => ({
      caseId: s.id,
      caseNumber: s.caseNumber,
      subject: s.subject,
      category: s.category,
      channel: s.channel,
      chatId: s.chatId ?? null, // its messages and attachments stay in this chat
      mergedAt: s.mergedAt,
      mergedById: s.mergedById,
      reason: s.mergeReason,
      linkedJobIds: linkedJobIdsOf(s),
      sla: {
        firstResponseBreachedAt: s.firstResponseBreachedAt,
        resolutionBreachedAt: s.resolutionBreachedAt,
        pastResolutionBreaches: s.pastResolutionBreaches ?? [],
      },
    })),
    originEvents: events.map(e => ({
      ...e,
      origin: { caseId: e.caseId, caseNumber: numberOf.get(e.caseId) ?? null },
    })),
  };
};

export const supportMergeServices = {
  detectOnDemand,
  listDuplicates,
  dismiss,
  proposeMerge,
  mergeCases,
  resolveCaseNumber,
};
