// P2-RSK-2: temporary safety restrictions, permanent freezes and appeals
// (support-and-risk.md "Restrictions, freezes and appeals"; CD-17, CD-59).
//
// - A restriction is placed directly by FRA/CMP and expires after
//   `risk.restrictionHours` unless a different manager confirms it through the
//   `risk.restriction_review` approval.
// - A freeze is prepared (`risk.freeze`), a different person approves, and the
//   executor sets it. The same approval type lifts a freeze (payload.action).
// - An appeal is decided through `risk.appeal` (the approval refuses the
//   original decider).
// `User.riskStatus` is the cache; it changes in the same transaction as the
// measure. Enforcement lives in dispatch (eligibility, go online, accept
// recheck) and bookings (creation guard); login, appeals, support and
// withdrawals are untouched.
import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { Access, accessHelpers } from '../access/access.service';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { approvalServices } from '../approvals/approval.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { EVENT } from './risk.constants';
import { OFFER_WITHDRAWN_REASON, withdrawOffersOfBlockedRider } from '../dispatch/dispatch.withdraw';
import { closeRiderShift } from '../riders/rider.shift';
import {
  APPEAL_STATUS,
  AppealOutcome,
  MEASURE_STATUS,
  REASON_CODES,
  ReasonCode,
  addWorkingDays,
  appealDeadline,
  openKeyOfMeasure,
  restrictionExpiry,
  riskStatusOf,
} from './risk.measures.rules';

type Actor = { userId: string; role: string; ip?: string | null };
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type Evidence = { type: string; id: string; note?: string }[];

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';
const actorId = (a: Actor | { userId: string; role: string }) => ({
  actorId: a.userId,
  actorRole: a.role,
});

// ---- helpers -----------------------------------------------------------------

const alertEvent = (
  tx: Tx,
  alertId: string | null | undefined,
  kind: string,
  actor: { userId: string; role: string } | null,
  text: string | undefined,
  data: Record<string, unknown>,
) =>
  alertId
    ? tx.riskAlertEvent.create({
        data: {
          alertId,
          kind,
          actorId: actor?.userId ?? null,
          actorRole: actor?.role ?? null,
          text: text ?? null,
          data: data as never,
        },
      })
    : Promise.resolve(null);

const auditMeasure = (
  tx: Tx,
  actor: { userId: string; role: string; ip?: string | null } | null,
  access: Access | null,
  action: string,
  entityType: string,
  entityId: string,
  before: unknown,
  after: unknown,
  reason?: string,
) =>
  audit.record(
    {
      ...(actor ? actorId(actor) : {}),
      actorProfiles: access?.profiles,
      action,
      entityType,
      entityId,
      before,
      after,
      reason: reason ?? null,
      ip: actor?.ip,
    },
    tx,
  );

/** Stored notification to the subject; never throws (the change is already made). */
const tell = async (
  userId: string,
  type: 'risk_measure' | 'risk_appeal',
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  try {
    await notificationService.createNotificationForUser({ userId, type, title, message, data });
  } catch (e) {
    console.error('Risk notification failed:', describeError(e));
  }
};

const tellStaff = async (
  profile: string,
  type: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  try {
    const staff = await prisma.staffAccess.findMany({
      where: { profiles: { has: profile } },
      select: { userId: true },
      take: 50,
    });
    if (staff.length) {
      await notificationService.createNotificationForUsers(
        staff.map(s => s.userId),
        { type, title, message, data },
      );
    }
  } catch (e) {
    console.error('Risk staff notification failed:', describeError(e));
  }
};

/** Re-computes the cached User.riskStatus from the active measures (same transaction). */
const syncRiskStatus = async (tx: Tx, subjectId: string) => {
  const active = await tx.riskMeasure.findMany({
    where: { subjectId, status: MEASURE_STATUS.active },
    select: { kind: true },
  });
  const status = riskStatusOf(active);
  await tx.user.update({ where: { id: subjectId }, data: { riskStatus: status }, select: { id: true } });
  return status;
};

type MeasureRow = NonNullable<Awaited<ReturnType<typeof prisma.riskMeasure.findUnique>>>;

/**
 * Ends an active measure (conditional on `active`, so a race has one winner),
 * keeps the cache in step and closes the open appeals on it as moot.
 * Returns false when the measure was no longer active.
 */
const endMeasure = async (
  tx: Tx,
  m: Pick<MeasureRow, 'id' | 'subjectId'>,
  status: 'expired' | 'lifted' | 'superseded',
  by: string | null,
  reason: string,
) => {
  const res = await tx.riskMeasure.updateMany({
    where: { id: m.id, status: MEASURE_STATUS.active },
    data: {
      status,
      endedAt: new Date(),
      liftedById: by,
      liftReason: reason,
      openKey: `ended:${m.id}`,
      version: { increment: 1 },
    },
  });
  if (res.count !== 1) return false;
  await syncRiskStatus(tx, m.subjectId);
  const open = await tx.riskAppeal.findMany({
    where: { measureId: m.id, status: APPEAL_STATUS.open },
    select: { id: true },
  });
  for (const a of open) {
    await tx.riskAppeal.updateMany({
      where: { id: a.id, status: APPEAL_STATUS.open },
      data: { status: APPEAL_STATUS.closed, outcome: 'moot', openKey: `done:${a.id}`, decidedAt: new Date() },
    });
  }
  return true;
};

const loadSubject = async (subjectId: string, access: Access) => {
  const u = await prisma.user.findFirst({
    where: { id: subjectId, isDeleted: false },
    select: { id: true, role: true, zoneId: true, riskStatus: true },
  });
  if (!u) throw new AppError(httpStatus.NOT_FOUND, 'Subject not found');
  if (u.role !== 'rider' && u.role !== 'user' && u.role !== 'institute') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only a customer or a rider can be restricted');
  }
  if (u.zoneId) accessHelpers.assertZoneAccess(access, u.zoneId);
  return { ...u, subjectType: u.role === 'rider' ? 'rider' : 'customer' };
};

/** An alert may be attached only if its decision asked for this measure for this subject. */
const checkAlert = async (
  alertId: string | undefined,
  subjectId: string,
  outcome: 'restriction_requested' | 'freeze_requested',
) => {
  if (!alertId) return null;
  const a = await prisma.riskAlert.findUnique({
    where: { id: alertId },
    select: { id: true, subjectId: true, decision: true, status: true },
  });
  if (!a) throw new AppError(httpStatus.NOT_FOUND, 'Alert not found');
  if (a.subjectId !== subjectId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The alert is about a different subject');
  }
  if (a.decision !== outcome || (a.status !== 'decided' && a.status !== 'closed')) {
    throw new AppError(httpStatus.CONFLICT, `The alert has no ${outcome} decision`);
  }
  return a.id;
};

const reasonText = (code: string) => REASON_CODES[code as ReasonCode] ?? REASON_CODES.OTHER;

const idemKey = async (type: string, entityId: string, prefix: string) => {
  const n = await prisma.approvalRequest.count({ where: { type, entityId } });
  return `${prefix}:${entityId}:${n}`;
};

const pendingRequest = (type: string, entityId: string) =>
  prisma.approvalRequest.findFirst({ where: { type, entityId, status: 'PENDING' }, select: { id: true } });

// ---- restriction ---------------------------------------------------------------

const placeRestriction = async (
  input: { subjectId: string; reasonCode: ReasonCode; reason?: string; evidence: Evidence; alertId?: string },
  actor: Actor,
  access: Access,
) => {
  const subject = await loadSubject(input.subjectId, access);
  const alertId = await checkAlert(input.alertId, subject.id, 'restriction_requested');
  const hours = Number(await getSetting('risk.restrictionHours'));
  const now = new Date();
  let measure: MeasureRow;
  try {
    measure = await prisma.$transaction(async tx => {
      const active = await tx.riskMeasure.findFirst({
        where: { subjectId: subject.id, status: MEASURE_STATUS.active },
        select: { id: true, kind: true },
      });
      if (active) {
        throw new AppError(httpStatus.CONFLICT, `The account already has an active ${active.kind}`);
      }
      const created = await tx.riskMeasure.create({
        data: {
          openKey: openKeyOfMeasure('restriction', subject.id),
          kind: 'restriction',
          subjectId: subject.id,
          subjectType: subject.subjectType,
          zoneId: subject.zoneId ?? null,
          reasonCode: input.reasonCode,
          reason: input.reason ?? null,
          evidence: input.evidence as never,
          alertId,
          placedById: actor.userId,
          placedByRole: actor.role,
          expiresAt: restrictionExpiry(now, hours),
        },
      });
      await syncRiskStatus(tx, subject.id);
      if (subject.subjectType === 'rider') {
        // Out of the online list at once; jobs already accepted continue.
        await tx.user.update({
          where: { id: subject.id },
          data: { riderAvailability: 'offline', onlineStatus: 'offline', riderStateChangedAt: now },
          select: { id: true },
        });
      }
      await auditMeasure(tx, actor, access, 'risk.restriction_placed', 'risk_measure', created.id,
        { riskStatus: subject.riskStatus ?? 'none' },
        { riskStatus: 'restricted', reasonCode: input.reasonCode, expiresAt: created.expiresAt, alertId },
        input.reason);
      await alertEvent(tx, alertId, EVENT.measurePlaced, actor, input.reason, {
        measureId: created.id,
        kind: 'restriction',
        expiresAt: created.expiresAt,
      });
      return created;
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new AppError(httpStatus.CONFLICT, 'The account already has an active restriction');
    }
    throw e;
  }
  if (subject.subjectType === 'rider') {
    // After the commit: live offers end now and their jobs are searched again.
    // Never throws, so the restriction stays whatever happens here.
    await withdrawOffersOfBlockedRider(subject.id, OFFER_WITHDRAWN_REASON.riskRestricted);
    await closeRiderShift(subject.id, 'risk_restricted');
  }
  await tell(
    subject.id,
    'risk_measure',
    'Your account is temporarily restricted',
    `${REASON_CODES[input.reasonCode]} The restriction lasts up to ${hours} hours unless it is reviewed and confirmed. You can still sign in, contact support and appeal.`,
    { measureId: measure.id, kind: 'restriction', expiresAt: measure.expiresAt },
  );
  return measure;
};

const loadMeasure = async (id: string, access: Access) => {
  const m = await prisma.riskMeasure.findUnique({ where: { id } });
  if (!m) throw new AppError(httpStatus.NOT_FOUND, 'Measure not found');
  if (m.zoneId) accessHelpers.assertZoneAccess(access, m.zoneId);
  return m;
};

/** FRA/CMP prepare the confirmation; a different manager (OPM or RFM) approves it. */
const requestConfirmation = async (id: string, note: string, actor: Actor, access: Access) => {
  const m = await loadMeasure(id, access);
  if (m.kind !== 'restriction' || m.status !== MEASURE_STATUS.active) {
    throw new AppError(httpStatus.CONFLICT, 'Only an active restriction can be confirmed');
  }
  if (m.confirmedAt) throw new AppError(httpStatus.CONFLICT, 'The restriction is already confirmed');
  if (m.expiresAt && m.expiresAt.getTime() <= Date.now()) {
    throw new AppError(httpStatus.CONFLICT, 'The restriction has expired');
  }
  if (await pendingRequest('risk.restriction_review', m.id)) {
    throw new AppError(httpStatus.CONFLICT, 'A confirmation is already waiting for a manager');
  }
  const { request } = await approvalServices.createRequest(
    {
      type: 'risk.restriction_review',
      payload: { measureId: m.id, subjectId: m.subjectId },
      entityType: 'risk_measure',
      entityId: m.id,
      reason: note,
      idempotencyKey: await idemKey('risk.restriction_review', m.id, 'risk.confirm'),
    },
    actor,
    access,
  );
  if (m.alertId) {
    await prisma.riskAlertEvent
      .create({
        data: {
          alertId: m.alertId,
          kind: EVENT.confirmRequested,
          actorId: actor.userId,
          actorRole: actor.role,
          text: note,
          data: { measureId: m.id, approvalId: request.id } as never,
        },
      })
      .catch(() => undefined);
  }
  return request;
};

// ---- freeze ----------------------------------------------------------------------

const requestFreeze = async (
  input: { subjectId: string; reasonCode: ReasonCode; reason: string; evidence: Evidence; alertId?: string },
  actor: Actor,
  access: Access,
) => {
  const subject = await loadSubject(input.subjectId, access);
  const alertId = await checkAlert(input.alertId, subject.id, 'freeze_requested');
  if (subject.riskStatus === 'frozen') {
    throw new AppError(httpStatus.CONFLICT, 'The account is already frozen');
  }
  if (await pendingRequest('risk.freeze', subject.id)) {
    throw new AppError(httpStatus.CONFLICT, 'A freeze for this account is already waiting for approval');
  }
  const { request } = await approvalServices.createRequest(
    {
      type: 'risk.freeze',
      payload: {
        action: 'freeze',
        subjectId: subject.id,
        subjectType: subject.subjectType,
        zoneId: subject.zoneId ?? null,
        reasonCode: input.reasonCode,
        reason: input.reason,
        evidence: input.evidence,
        alertId,
      },
      entityType: 'user',
      entityId: subject.id,
      reason: input.reason,
      idempotencyKey: await idemKey('risk.freeze', subject.id, 'risk.freeze'),
    },
    actor,
    access,
  );
  return request;
};

/**
 * Who may lift (not fixed by the spec; documented): a restriction is lifted
 * directly by FRA/CMP (`risk.restriction:do`); a freeze needs the maker-checker
 * path again (prepare `risk.freeze` with action `lift`, FND or OPM approves).
 */
const liftMeasure = async (id: string, note: string, actor: Actor, access: Access) => {
  const m = await loadMeasure(id, access);
  if (m.status !== MEASURE_STATUS.active) {
    throw new AppError(httpStatus.CONFLICT, `The measure is already ${m.status}`);
  }
  if (m.kind === 'freeze') {
    if (!access.permissions.has('risk.freeze:prepare')) {
      throw new AppError(httpStatus.FORBIDDEN, 'You cannot prepare the lifting of a freeze');
    }
    if (await pendingRequest('risk.freeze', m.subjectId)) {
      throw new AppError(httpStatus.CONFLICT, 'A request for this account is already waiting for approval');
    }
    const { request } = await approvalServices.createRequest(
      {
        type: 'risk.freeze',
        payload: { action: 'lift', measureId: m.id, subjectId: m.subjectId },
        entityType: 'user',
        entityId: m.subjectId,
        reason: note,
        idempotencyKey: await idemKey('risk.freeze', m.subjectId, 'risk.unfreeze'),
      },
      actor,
      access,
    );
    return { measure: m, approval: request, approvalId: request.id as string, pendingApproval: true };
  }
  if (!access.permissions.has('risk.restriction:do')) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot lift a restriction');
  }
  const ended = await prisma.$transaction(async tx => {
    const ok = await endMeasure(tx, m, 'lifted', actor.userId, note);
    if (ok) {
      await auditMeasure(tx, actor, access, 'risk.measure_lifted', 'risk_measure', m.id,
        { status: 'active' }, { status: 'lifted', riskStatus: 'recomputed' }, note);
      await alertEvent(tx, m.alertId, EVENT.measureLifted, actor, note, { measureId: m.id, kind: m.kind });
    }
    return ok;
  });
  if (!ended) throw new AppError(httpStatus.CONFLICT, 'The measure changed at the same time; reload');
  await tell(m.subjectId, 'risk_measure', 'Your account restriction was lifted',
    'You can use the app as normal again.', { measureId: m.id, kind: m.kind });
  return {
    measure: await prisma.riskMeasure.findUniqueOrThrow({ where: { id } }),
    approval: null,
    approvalId: null,
    pendingApproval: false,
  };
};

// ---- the person: status and appeal ---------------------------------------------------

const activeMeasureOf = (subjectId: string) =>
  prisma.riskMeasure.findFirst({
    where: { subjectId, status: MEASURE_STATUS.active },
    orderBy: [{ kind: 'asc' }, { createdAt: 'desc' }], // 'freeze' sorts before 'restriction': freeze first
  });

const myStatus = async (userId: string) => {
  const [days, supportEmail, supportPhone] = await Promise.all([
    getSetting('risk.appealWindowDays'),
    getSetting('support.email'),
    getSetting('support.phone'),
  ]);
  const m = await activeMeasureOf(userId);
  if (!m) return { riskStatus: 'none', measure: null, canAppeal: false, appeal: null };
  const appeal = await prisma.riskAppeal.findFirst({
    where: { measureId: m.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, outcome: true, dueAt: true, createdAt: true, decidedAt: true },
  });
  const deadline = appealDeadline(m.createdAt, Number(days));
  const open = appeal?.status === APPEAL_STATUS.open;
  return {
    riskStatus: m.kind === 'freeze' ? 'frozen' : 'restricted',
    measure: {
      id: m.id,
      kind: m.kind,
      reasonCode: m.reasonCode,
      reason: reasonText(m.reasonCode),
      since: m.createdAt,
      expiresAt: m.confirmedAt ? null : m.expiresAt,
      confirmed: !!m.confirmedAt,
    },
    canAppeal: !open && deadline.getTime() > Date.now(),
    appealDeadline: deadline,
    appeal,
    howToAppeal:
      'Send your appeal from this screen (POST /risk/appeals/mine) within ' +
      `${days} days of the restriction. You can still sign in and contact support at ${supportEmail}` +
      (supportPhone ? ` or ${supportPhone}` : '') +
      '. A rider can still withdraw verified, undisputed earnings.',
  };
};

const submitAppeal = async (
  userId: string,
  input: { statement: string; attachments?: { url: string; name?: string }[] },
) => {
  const m = await activeMeasureOf(userId);
  if (!m) throw new AppError(httpStatus.NOT_FOUND, 'There is no active restriction or freeze to appeal');
  const [days, workDays] = await Promise.all([
    getSetting('risk.appealWindowDays'),
    getSetting('risk.appealDecisionWorkingDays'),
  ]);
  const now = new Date();
  if (appealDeadline(m.createdAt, Number(days)).getTime() <= now.getTime()) {
    throw new AppError(httpStatus.CONFLICT, `The ${days}-day appeal window has passed; contact support`);
  }
  let appeal;
  try {
    appeal = await prisma.$transaction(async tx => {
      const created = await tx.riskAppeal.create({
        data: {
          openKey: m.id,
          measureId: m.id,
          subjectId: userId,
          statement: input.statement,
          attachments: (input.attachments ?? undefined) as never,
          dueAt: addWorkingDays(now, Number(workDays)),
        },
      });
      await auditMeasure(tx, { userId, role: 'subject' }, null, 'risk.appeal_submitted', 'risk_appeal', created.id,
        null, { measureId: m.id, dueAt: created.dueAt });
      await alertEvent(tx, m.alertId, EVENT.appealSubmitted, { userId, role: 'subject' }, undefined, {
        measureId: m.id,
        appealId: created.id,
      });
      return created;
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new AppError(httpStatus.CONFLICT, 'You already have an open appeal for this measure');
    }
    throw e;
  }
  await tellStaff('CMP', 'risk_appeal', 'New appeal', `An appeal is due by ${appeal.dueAt.toISOString().slice(0, 10)}.`, {
    appealId: appeal.id,
    measureId: m.id,
  });
  return appeal;
};

/** CMP prepares the decision; OPM (or an independent manager) approves it. */
const requestAppealDecision = async (
  id: string,
  input: { outcome: AppealOutcome; note: string },
  actor: Actor,
  access: Access,
) => {
  const appeal = await prisma.riskAppeal.findUnique({ where: { id } });
  if (!appeal) throw new AppError(httpStatus.NOT_FOUND, 'Appeal not found');
  if (appeal.status !== APPEAL_STATUS.open) {
    throw new AppError(httpStatus.CONFLICT, `The appeal is already ${appeal.status}`);
  }
  const m = await loadMeasure(appeal.measureId, access);
  if (await pendingRequest('risk.appeal', appeal.id)) {
    throw new AppError(httpStatus.CONFLICT, 'A decision is already waiting for approval');
  }
  // CD-59: whoever made the original decision may not decide the appeal.
  const originalDeciderId = m.freezeDeciderId ?? m.confirmedById ?? m.placedById;
  const { request } = await approvalServices.createRequest(
    {
      type: 'risk.appeal',
      payload: {
        appealId: appeal.id,
        measureId: m.id,
        outcome: input.outcome,
        note: input.note,
        originalDeciderId,
      },
      entityType: 'risk_appeal',
      entityId: appeal.id,
      reason: input.note,
      idempotencyKey: await idemKey('risk.appeal', appeal.id, 'risk.appeal'),
    },
    actor,
    access,
  );
  await prisma.riskAppeal.updateMany({
    where: { id: appeal.id, status: APPEAL_STATUS.open },
    data: { decisionRequestId: request.id },
  });
  if (m.alertId) {
    await prisma.riskAlertEvent
      .create({
        data: {
          alertId: m.alertId,
          kind: EVENT.appealDecisionRequested,
          actorId: actor.userId,
          actorRole: actor.role,
          text: input.note,
          data: { appealId: appeal.id, approvalId: request.id, outcome: input.outcome } as never,
        },
      })
      .catch(() => undefined);
  }
  return request;
};

// ---- staff reads ------------------------------------------------------------------------

const zoneWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }, { zoneId: { isSet: false } }] } : {};
};

const listMeasures = async (
  q: { kind?: string; status?: string; subjectId?: string; subjectType?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const where = {
    ...zoneWhere(access),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.subjectId ? { subjectId: q.subjectId } : {}),
    ...(q.subjectType ? { subjectType: q.subjectType } : {}),
  };
  const [total, data] = await Promise.all([
    prisma.riskMeasure.count({ where }),
    prisma.riskMeasure.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
  ]);
  return { data, meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) } };
};

const getMeasure = async (id: string, access: Access) => {
  const m = await loadMeasure(id, access);
  const [appeals, approvals] = await Promise.all([
    prisma.riskAppeal.findMany({ where: { measureId: id }, orderBy: { createdAt: 'desc' } }),
    prisma.approvalRequest.findMany({
      where: { entityId: { in: [id, m.subjectId] }, type: { in: ['risk.restriction_review', 'risk.freeze'] } },
      select: { id: true, type: true, status: true, makerId: true, checkerId: true, createdAt: true, decidedAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);
  return { ...m, appeals, approvals };
};

const listAppeals = async (
  q: { status?: string; overdue?: boolean; measureId?: string; subjectId?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  let measureScope: { measureId: { in: string[] } } | Record<string, never> = {};
  if (accessHelpers.zoneFilter(access)) {
    const visible = await prisma.riskMeasure.findMany({
      where: zoneWhere(access),
      select: { id: true },
      take: 5000,
    });
    measureScope = { measureId: { in: visible.map(v => v.id) } };
  }
  const where = {
    ...measureScope,
    ...(q.status ? { status: q.status } : {}),
    ...(q.overdue ? { status: APPEAL_STATUS.open, dueAt: { lt: new Date() } } : {}),
    ...(q.measureId ? { measureId: q.measureId } : {}),
    ...(q.subjectId ? { subjectId: q.subjectId } : {}),
  };
  const [total, data] = await Promise.all([
    prisma.riskAppeal.count({ where }),
    prisma.riskAppeal.findMany({ where, orderBy: { dueAt: 'asc' }, skip: (page - 1) * limit, take: limit }),
  ]);
  const now = Date.now();
  return {
    data: data.map(a => ({
      ...a,
      overdue: a.status === APPEAL_STATUS.open && a.dueAt.getTime() < now,
    })),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

// ---- executors (idempotent on the approval request id) ----------------------------------------

/** risk.restriction_review: the restriction becomes confirmed and stays until lifted. */
export const executeRestrictionReview: Parameters<typeof registerApprovalExecutor>[1] = async ({ request, actor }) => {
  const p = request.payload as { measureId: string };
  const m = await prisma.riskMeasure.findUnique({ where: { id: p.measureId } });
  if (!m) throw new Error('Measure not found');
  if (m.confirmApprovalId === request.id) return { measureId: m.id, confirmed: true, already: true };
  if (m.kind !== 'restriction') return { measureId: m.id, skipped: 'not_a_restriction' };
  if (m.status !== MEASURE_STATUS.active) return { measureId: m.id, skipped: m.status };
  if (actor.userId === m.placedById) {
    throw new Error('The person who placed the restriction cannot confirm it');
  }
  const now = new Date();
  const res = await prisma.$transaction(async tx => {
    // Loses against the expiry sweep when the 72 hours ran out first.
    const r = await tx.riskMeasure.updateMany({
      where: {
        id: m.id,
        status: MEASURE_STATUS.active,
        AND: [unset('confirmedAt')],
        OR: [{ expiresAt: null }, { expiresAt: { isSet: false } }, { expiresAt: { gt: now } }],
      },
      data: {
        confirmedAt: now,
        confirmedById: actor.userId,
        confirmApprovalId: request.id,
        expiresAt: null,
        version: { increment: 1 },
      },
    });
    if (r.count !== 1) return false;
    await auditMeasure(tx, actor, null, 'risk.restriction_confirmed', 'risk_measure', m.id,
      { confirmed: false }, { confirmed: true, confirmedById: actor.userId, approvalId: request.id });
    await alertEvent(tx, m.alertId, EVENT.measureConfirmed, actor, undefined, {
      measureId: m.id,
      approvalId: request.id,
    });
    return true;
  });
  if (!res) {
    const now2 = await prisma.riskMeasure.findUnique({ where: { id: m.id }, select: { status: true } });
    return { measureId: m.id, skipped: now2?.status ?? 'changed' };
  }
  await tell(m.subjectId, 'risk_measure', 'Your account restriction was confirmed',
    'A manager reviewed and confirmed the restriction. It stays until it is lifted. You can appeal from the app.',
    { measureId: m.id, kind: 'restriction' });
  return { measureId: m.id, confirmed: true };
};

/** risk.freeze: action `freeze` sets the freeze, action `lift` removes it. */
export const executeFreeze: Parameters<typeof registerApprovalExecutor>[1] = async ({ request, actor }) => {
  const p = request.payload as {
    action?: 'freeze' | 'lift';
    subjectId: string;
    subjectType?: string;
    zoneId?: string | null;
    reasonCode?: ReasonCode;
    reason?: string;
    evidence?: Evidence;
    alertId?: string | null;
    measureId?: string;
  };
  if (p.action === 'lift') {
    const m = p.measureId ? await prisma.riskMeasure.findUnique({ where: { id: p.measureId } }) : null;
    if (!m) throw new Error('Measure not found');
    if (m.status !== MEASURE_STATUS.active) return { measureId: m.id, skipped: m.status };
    const ok = await prisma.$transaction(async tx => {
      const ended = await endMeasure(tx, m, 'lifted', actor.userId, `approval ${request.id}`);
      if (ended) {
        await auditMeasure(tx, actor, null, 'risk.measure_lifted', 'risk_measure', m.id,
          { status: 'active' }, { status: 'lifted', approvalId: request.id });
        await alertEvent(tx, m.alertId, EVENT.measureLifted, actor, undefined, {
          measureId: m.id,
          approvalId: request.id,
        });
      }
      return ended;
    });
    if (ok) {
      await tell(m.subjectId, 'risk_measure', 'Your account freeze was lifted',
        'You can use the app as normal again.', { measureId: m.id, kind: 'freeze' });
    }
    return { measureId: m.id, lifted: ok };
  }

  const existing = await prisma.riskMeasure.findFirst({ where: { freezeApprovalId: request.id } });
  if (existing) return { measureId: existing.id, already: true };
  const subject = await prisma.user.findFirst({
    where: { id: p.subjectId, isDeleted: false },
    select: { id: true, role: true, zoneId: true },
  });
  if (!subject) throw new Error('Subject not found');
  let created: MeasureRow;
  try {
    created = await prisma.$transaction(async tx => {
      const restriction = await tx.riskMeasure.findFirst({
        where: { subjectId: subject.id, kind: 'restriction', status: MEASURE_STATUS.active },
      });
      // A restriction turns into the freeze: it ends here, and the freeze starts.
      if (restriction) await endMeasure(tx, restriction, 'superseded', actor.userId, `freeze ${request.id}`);
      const f = await tx.riskMeasure.create({
        data: {
          openKey: openKeyOfMeasure('freeze', subject.id),
          kind: 'freeze',
          subjectId: subject.id,
          subjectType: subject.role === 'rider' ? 'rider' : 'customer',
          zoneId: subject.zoneId ?? null,
          reasonCode: p.reasonCode ?? 'OTHER',
          reason: p.reason ?? null,
          evidence: (p.evidence ?? []) as never,
          alertId: p.alertId ?? null,
          placedById: request.makerId,
          freezeApprovalId: request.id,
          freezeDeciderId: request.checkerId ?? actor.userId,
        },
      });
      await syncRiskStatus(tx, subject.id);
      if (subject.role === 'rider') {
        await tx.user.update({
          where: { id: subject.id },
          data: { riderAvailability: 'offline', onlineStatus: 'offline', riderStateChangedAt: new Date() },
          select: { id: true },
        });
      }
      await auditMeasure(tx, actor, null, 'risk.freeze_set', 'risk_measure', f.id,
        { riskStatus: restriction ? 'restricted' : 'none' },
        { riskStatus: 'frozen', approvalId: request.id, makerId: request.makerId, reasonCode: f.reasonCode });
      await alertEvent(tx, f.alertId, EVENT.measureFrozen, actor, undefined, {
        measureId: f.id,
        approvalId: request.id,
      });
      return f;
    });
  } catch (e) {
    if (isUniqueViolation(e)) return { skipped: 'already_frozen' };
    throw e;
  }
  if (subject.role === 'rider') {
    await withdrawOffersOfBlockedRider(subject.id, OFFER_WITHDRAWN_REASON.riskFrozen);
    await closeRiderShift(subject.id, 'risk_frozen');
  }
  await tell(created.subjectId, 'risk_measure', 'Your account is frozen',
    `${reasonText(created.reasonCode)} You can still sign in, contact support and appeal.`,
    { measureId: created.id, kind: 'freeze' });
  return { measureId: created.id };
};

/** risk.appeal: upheld keeps the measure, overturned lifts it. */
export const executeAppealDecision: Parameters<typeof registerApprovalExecutor>[1] = async ({ request, actor }) => {
  const p = request.payload as { appealId: string; measureId: string; outcome: AppealOutcome; note?: string };
  const appeal = await prisma.riskAppeal.findUnique({ where: { id: p.appealId } });
  if (!appeal) throw new Error('Appeal not found');
  if (appeal.status !== APPEAL_STATUS.open) {
    return { appealId: appeal.id, skipped: appeal.status, already: appeal.decisionRequestId === request.id };
  }
  const m = await prisma.riskMeasure.findUnique({ where: { id: appeal.measureId } });
  const decided = await prisma.$transaction(async tx => {
    const r = await tx.riskAppeal.updateMany({
      where: { id: appeal.id, status: APPEAL_STATUS.open },
      data: {
        status: APPEAL_STATUS.decided,
        outcome: p.outcome,
        decidedById: request.checkerId ?? actor.userId,
        decidedAt: new Date(),
        decisionNote: p.note ?? null,
        decisionRequestId: request.id,
        openKey: `done:${appeal.id}`,
      },
    });
    if (r.count !== 1) return false;
    let lifted = false;
    if (p.outcome === 'overturned' && m) {
      // The appeal is already decided, so the moot-closing inside endMeasure finds no open appeal.
      lifted = await endMeasure(tx, m, 'lifted', actor.userId, `appeal ${appeal.id} overturned`);
    }
    await auditMeasure(tx, actor, null, 'risk.appeal_decided', 'risk_appeal', appeal.id,
      { status: 'open' }, { status: 'decided', outcome: p.outcome, measureLifted: lifted, approvalId: request.id }, p.note);
    await alertEvent(tx, m?.alertId, EVENT.appealDecided, actor, p.note, {
      appealId: appeal.id,
      outcome: p.outcome,
      measureLifted: lifted,
    });
    return true;
  });
  if (decided) {
    await tell(
      appeal.subjectId,
      'risk_appeal',
      p.outcome === 'overturned' ? 'Your appeal was successful' : 'Your appeal was not upheld',
      p.outcome === 'overturned'
        ? 'The restriction on your account was lifted.'
        : 'We reviewed your appeal and the restriction stays. You can contact support for more information.',
      { appealId: appeal.id, outcome: p.outcome, measureId: appeal.measureId },
    );
  }
  return { appealId: appeal.id, outcome: p.outcome, decided };
};

registerApprovalExecutor('risk.restriction_review', executeRestrictionReview);
registerApprovalExecutor('risk.freeze', executeFreeze);
registerApprovalExecutor('risk.appeal', executeAppealDecision);

// ---- sweep (cron) -----------------------------------------------------------------------------------

/**
 * Lifts restrictions that were not confirmed in time and flags appeals past
 * their working-day deadline. Every change is a conditional update, so two
 * pods or a repeated run change nothing twice.
 */
export const runMeasureSweep = async (now: Date = new Date()) => {
  let expired = 0;
  let flagged = 0;
  const due = await prisma.riskMeasure.findMany({
    where: {
      kind: 'restriction',
      status: MEASURE_STATUS.active,
      AND: [unset('confirmedAt')],
      expiresAt: { lte: now },
    },
    take: 200,
  });
  for (const m of due) {
    try {
      const ok = await prisma.$transaction(async tx => {
        // Re-checks "unconfirmed" in the same conditional update that ends it.
        const res = await tx.riskMeasure.updateMany({
          where: { id: m.id, status: MEASURE_STATUS.active, AND: [unset('confirmedAt')], expiresAt: { lte: now } },
          data: {
            status: MEASURE_STATUS.expired,
            endedAt: now,
            liftReason: 'not_confirmed_in_time',
            openKey: `ended:${m.id}`,
            version: { increment: 1 },
          },
        });
        if (res.count !== 1) return false;
        await syncRiskStatus(tx, m.subjectId);
        const open = await tx.riskAppeal.findMany({
          where: { measureId: m.id, status: APPEAL_STATUS.open },
          select: { id: true },
        });
        for (const a of open) {
          await tx.riskAppeal.updateMany({
            where: { id: a.id, status: APPEAL_STATUS.open },
            data: { status: APPEAL_STATUS.closed, outcome: 'moot', openKey: `done:${a.id}`, decidedAt: now },
          });
        }
        await auditMeasure(tx, null, null, 'risk.restriction_expired', 'risk_measure', m.id,
          { status: 'active' }, { status: 'expired', reason: 'not_confirmed_in_time' });
        await alertEvent(tx, m.alertId, EVENT.measureExpired, null, undefined, { measureId: m.id });
        return true;
      });
      if (!ok) continue;
      expired += 1;
      await prisma.approvalRequest
        .updateMany({
          where: { type: 'risk.restriction_review', entityId: m.id, status: 'PENDING' },
          data: { status: 'CANCELLED', decisionReason: 'The restriction expired', decidedAt: now },
        })
        .catch(() => undefined);
      await tell(m.subjectId, 'risk_measure', 'Your account restriction ended',
        'The temporary restriction ended because it was not confirmed. You can use the app as normal again.',
        { measureId: m.id, kind: 'restriction' });
    } catch (e) {
      console.error('Restriction expiry failed:', describeError(e));
    }
  }

  const overdue = await prisma.riskAppeal.findMany({
    where: { status: APPEAL_STATUS.open, AND: [unset('overdueAt')], dueAt: { lt: now } },
    take: 200,
  });
  for (const a of overdue) {
    try {
      const res = await prisma.riskAppeal.updateMany({
        where: { id: a.id, status: APPEAL_STATUS.open, AND: [unset('overdueAt')] },
        data: { overdueAt: now },
      });
      if (res.count !== 1) continue;
      flagged += 1;
      await audit.record({
        action: 'risk.appeal_overdue',
        entityType: 'risk_appeal',
        entityId: a.id,
        after: { dueAt: a.dueAt },
      });
      await tellStaff('CMP', 'risk_appeal_overdue', 'Appeal overdue',
        'An appeal passed its 5-working-day decision deadline.', { appealId: a.id, measureId: a.measureId });
      await tellStaff('OPM', 'risk_appeal_overdue', 'Appeal overdue',
        'An appeal passed its 5-working-day decision deadline.', { appealId: a.id, measureId: a.measureId });
    } catch (e) {
      console.error('Appeal overdue flag failed:', describeError(e));
    }
  }
  return { expired, flagged };
};

export const riskMeasureServices = {
  placeRestriction,
  requestConfirmation,
  requestFreeze,
  liftMeasure,
  myStatus,
  submitAppeal,
  requestAppealDecision,
  listMeasures,
  getMeasure,
  listAppeals,
  runMeasureSweep,
};
