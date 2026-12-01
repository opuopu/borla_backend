import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { Access, accessHelpers, accessServices } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import {
  ALERT_TRANSITIONS,
  AlertStatus,
  DecisionOutcome,
  EVENT,
  RISK_PROFILE,
  RULE_VERSION,
  RiskKind,
  SubjectType,
} from './risk.constants';
import { RiskEvidence, SignalCounts, SignalInput, mergeSignal } from './risk.rules';

type Actor = { userId: string; role: string; ip?: string | null };

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

export type RiskSignal = {
  kind: RiskKind;
  subjectType: SubjectType;
  subjectId: string;
  bookingId?: string | null;
  jobNumber?: string | null;
  zoneId?: string | null;
  code: string;
  weight: number;
  evidence: SignalInput['evidence'];
  features?: Record<string, unknown>;
};

const addEvent = (
  alertId: string,
  kind: string,
  actor: { userId: string; role: string } | null,
  text?: string,
  data?: Record<string, unknown>,
) =>
  prisma.riskAlertEvent.create({
    data: {
      alertId,
      kind,
      actorId: actor?.userId ?? null,
      actorRole: actor?.role ?? null,
      text: text ?? null,
      data: (data ?? undefined) as never,
    },
  });

const openKeyOf = (s: { kind: string; subjectType: string; subjectId: string }) =>
  `${s.kind}:${s.subjectType}:${s.subjectId}`;

type Features = { signals?: SignalCounts; values?: Record<string, unknown> } | null;

/** Staff of the Fraud & Risk profile are told about a new or higher-band alert. */
const notifyQueue = async (
  alert: { id: string; kind: string; band: string; score: number },
  why: 'new' | 'raised',
) => {
  const staff = await prisma.staffAccess.findMany({
    where: { profiles: { has: RISK_PROFILE } },
    select: { userId: true },
    take: 50,
  });
  if (!staff.length) return;
  await notificationService.createNotificationForUsers(
    staff.map(s => s.userId),
    {
      type: 'risk_alert',
      title: why === 'new' ? 'New risk alert' : 'Risk alert raised',
      message: `${alert.kind} alert, band ${alert.band}, score ${alert.score}.`,
      data: { alertId: alert.id, kind: alert.kind, band: alert.band, score: alert.score },
    },
  );
};

/**
 * Records one signal: opens an alert for the subject and queue, or merges the
 * signal into the open one (evidence added, score raised). One open alert per
 * subject and queue (unique `openKey`); a race on create or update retries as
 * a merge. Never punitive. Throws on database errors: callers use `riskHooks`.
 */
export const raiseSignal = async (signal: RiskSignal) => {
  const openKey = openKeyOf(signal);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const existing = await prisma.riskAlert.findUnique({ where: { openKey } });
    if (!existing) {
      const m = mergeSignal(null, signal);
      if (m.added === 0) return null;
      try {
        const alert = await prisma.riskAlert.create({
          data: {
            openKey,
            kind: signal.kind,
            subjectType: signal.subjectType,
            subjectId: signal.subjectId,
            bookingId: signal.bookingId ?? null,
            jobNumber: signal.jobNumber ?? null,
            zoneId: signal.zoneId ?? null,
            score: m.score,
            band: m.band,
            ruleVersion: RULE_VERSION,
            reasonCodes: m.reasonCodes,
            features: { signals: m.signals, values: signal.features ?? {} } as never,
            evidence: m.evidence as never,
          },
        });
        await addEvent(alert.id, EVENT.created, null, undefined, {
          code: signal.code,
          score: m.score,
          band: m.band,
          ruleVersion: RULE_VERSION,
        });
        await notifyQueue(alert, 'new').catch(e =>
          console.error('Risk notify failed:', describeError(e)),
        );
        return alert;
      } catch (e) {
        if (isUniqueViolation(e)) continue;
        throw e;
      }
    }
    const f = (existing.features ?? null) as Features;
    const m = mergeSignal(
      {
        signals: f?.signals ?? {},
        evidence: (existing.evidence ?? []) as unknown as RiskEvidence[],
      },
      signal,
    );
    if (m.added === 0) return existing;
    const res = await prisma.riskAlert.updateMany({
      where: { id: existing.id, version: existing.version },
      data: {
        score: m.score,
        band: m.band,
        reasonCodes: m.reasonCodes,
        features: {
          signals: m.signals,
          values: { ...(f?.values ?? {}), ...(signal.features ?? {}) },
        } as never,
        evidence: m.evidence as never,
        version: { increment: 1 },
      },
    });
    if (res.count !== 1) continue;
    await addEvent(existing.id, EVENT.signal, null, undefined, {
      code: signal.code,
      added: m.added,
      scoreFrom: existing.score,
      score: m.score,
      band: m.band,
    });
    const raisedBand = m.band !== existing.band && (m.band === 'high' || m.band === 'critical');
    if (raisedBand) {
      await notifyQueue(
        { id: existing.id, kind: existing.kind, band: m.band, score: m.score },
        'raised',
      ).catch(e => console.error('Risk notify failed:', describeError(e)));
    }
    return prisma.riskAlert.findUniqueOrThrow({ where: { id: existing.id } });
  }
  throw new Error('Risk alert update kept conflicting');
};

// ---- staff ----------------------------------------------------------------

// Zone scope: scoped staff see alerts of their zones and alerts without a zone
// (customers have none; same rule as support cases, provisional).
const zoneWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }, { zoneId: { isSet: false } }] } : {};
};

const loadAlert = async (id: string, access: Access) => {
  const alert = await prisma.riskAlert.findUnique({ where: { id } });
  if (!alert) throw new AppError(httpStatus.NOT_FOUND, 'Alert not found');
  if (alert.zoneId) accessHelpers.assertZoneAccess(access, alert.zoneId);
  return alert;
};

const listAlerts = async (
  q: {
    kind?: string;
    band?: string;
    status?: string;
    subjectType?: string;
    subjectId?: string;
    assigneeId?: string;
    page?: number;
    limit?: number;
  },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const where = {
    ...zoneWhere(access),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.band ? { band: q.band } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.subjectType ? { subjectType: q.subjectType } : {}),
    ...(q.subjectId ? { subjectId: q.subjectId } : {}),
    ...(q.assigneeId === 'me'
      ? { assigneeId: access.userId }
      : q.assigneeId === 'none'
        ? { AND: [unset('assigneeId')] }
        : q.assigneeId
          ? { assigneeId: q.assigneeId }
          : {}),
  };
  const [total, data] = await Promise.all([
    prisma.riskAlert.count({ where }),
    prisma.riskAlert.findMany({
      where,
      orderBy: [{ score: 'desc' }, { createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return { data, meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) } };
};

const getAlert = async (id: string, access: Access) => {
  const alert = await loadAlert(id, access);
  const events = await prisma.riskAlertEvent.findMany({
    where: { alertId: id },
    orderBy: { createdAt: 'asc' },
  });
  return { ...alert, events };
};

const auditAlert = (
  actor: Actor,
  access: Access,
  action: string,
  alertId: string,
  before: unknown,
  after: unknown,
  reason?: string,
) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'risk_alert',
    entityId: alertId,
    before,
    after,
    reason: reason ?? null,
    ip: actor.ip,
  });

const assignAlert = async (
  id: string,
  assigneeId: string | null,
  actor: Actor,
  access: Access,
) => {
  const a = await loadAlert(id, access);
  if (a.status === 'closed' || a.status === 'decided') {
    throw new AppError(httpStatus.BAD_REQUEST, 'The alert is already decided');
  }
  if (assigneeId) {
    const assignee = await prisma.user.findFirst({
      where: { id: assigneeId, isDeleted: false },
      select: { id: true, role: true, accountType: true },
    });
    if (!assignee) throw new AppError(httpStatus.NOT_FOUND, 'Assignee not found');
    const theirs = await accessServices.resolveAccess(assignee);
    if (!theirs.permissions.has('risk.alerts:do')) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Assignee cannot work risk alerts');
    }
  }
  const to: AlertStatus | null =
    assigneeId && a.status === 'detected'
      ? 'triaged'
      : !assigneeId && a.status === 'triaged'
        ? 'detected'
        : null;
  const res = await prisma.riskAlert.updateMany({
    where: { id, status: a.status },
    data: { assigneeId, ...(to ? { status: to } : {}) },
  });
  if (res.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Alert changed at the same time; reload');
  }
  await addEvent(id, EVENT.assigned, actor, undefined, { from: a.assigneeId, to: assigneeId });
  await auditAlert(actor, access, 'risk.alert_assigned', id, { assigneeId: a.assigneeId }, { assigneeId });
  return loadAlert(id, access);
};

const changeStatus = async (
  id: string,
  to: AlertStatus,
  note: string | undefined,
  actor: Actor,
  access: Access,
) => {
  const a = await loadAlert(id, access);
  const from = a.status as AlertStatus;
  // `decided` only through the decision (decider is not the assignee).
  if (to === 'decided' || !ALERT_TRANSITIONS[from]?.includes(to)) {
    throw new AppError(httpStatus.BAD_REQUEST, `Cannot move an alert from ${from} to ${to}`);
  }
  if (to === 'investigating' && !a.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Assign the alert to an investigator first');
  }
  const res = await prisma.riskAlert.updateMany({
    where: { id, status: from },
    data: {
      status: to,
      // Closing frees the subject-and-queue slot for a new alert.
      ...(to === 'closed' ? { closedAt: new Date(), openKey: `closed:${id}` } : {}),
    },
  });
  if (res.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Alert changed at the same time; reload');
  }
  await addEvent(id, to === 'closed' ? EVENT.closed : EVENT.status, actor, note, { from, to });
  await auditAlert(actor, access, 'risk.alert_status', id, { status: from }, { status: to }, note);
  return loadAlert(id, access);
};

const addNote = async (id: string, text: string, actor: Actor, access: Access) => {
  const a = await loadAlert(id, access);
  if (a.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Alert is closed');
  const event = await addEvent(id, EVENT.note, actor, text);
  // The audit row carries no note text.
  await auditAlert(actor, access, 'risk.alert_note', id, null, { eventId: event.id });
  return event;
};

const addEvidence = async (
  id: string,
  input: { type: string; id: string; note?: string },
  actor: Actor,
  access: Access,
) => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const a = await loadAlert(id, access);
    if (a.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Alert is closed');
    const list = ((a.evidence ?? []) as unknown as RiskEvidence[]).slice();
    if (list.some(e => e.type === input.type && e.id === input.id)) {
      throw new AppError(httpStatus.CONFLICT, 'This evidence is already on the alert');
    }
    list.push({
      type: input.type,
      id: input.id,
      note: input.note,
      at: new Date().toISOString(),
      by: actor.userId,
    });
    const res = await prisma.riskAlert.updateMany({
      where: { id, version: a.version },
      data: { evidence: list as never, version: { increment: 1 } },
    });
    if (res.count !== 1) continue;
    await addEvent(id, EVENT.evidence, actor, input.note, { type: input.type, id: input.id });
    await auditAlert(actor, access, 'risk.alert_evidence', id, null, {
      type: input.type,
      id: input.id,
    });
    return loadAlert(id, access);
  }
  throw new AppError(httpStatus.CONFLICT, 'Alert changed at the same time; reload');
};

/**
 * Decision (CD-42): the decider must differ from the investigator (assignee)
 * who collected the evidence. Records the outcome only; P2-RSK-2 acts on the
 * `*_requested` outcomes. No measure is applied here.
 */
const decide = async (
  id: string,
  input: { outcome: DecisionOutcome; note: string },
  actor: Actor,
  access: Access,
) => {
  const a = await loadAlert(id, access);
  if (a.status !== 'investigating') {
    throw new AppError(httpStatus.CONFLICT, 'Only an alert under investigation can be decided');
  }
  if (!a.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Assign the alert to an investigator first');
  }
  if (a.assigneeId === actor.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'The decision must be made by someone other than the investigator',
    );
  }
  const res = await prisma.riskAlert.updateMany({
    where: { id, status: 'investigating', assigneeId: a.assigneeId },
    data: {
      status: 'decided',
      decision: input.outcome,
      decidedById: actor.userId,
      decidedAt: new Date(),
      decisionNote: input.note,
    },
  });
  if (res.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Alert changed at the same time; reload');
  }
  await addEvent(id, EVENT.decided, actor, input.note, {
    outcome: input.outcome,
    investigatorId: a.assigneeId,
  });
  await auditAlert(
    actor,
    access,
    'risk.alert_decided',
    id,
    { status: 'investigating' },
    { status: 'decided', outcome: input.outcome, investigatorId: a.assigneeId },
    input.note,
  );
  return loadAlert(id, access);
};

export const riskServices = {
  raiseSignal,
  listAlerts,
  getAlert,
  assignAlert,
  changeStatus,
  addNote,
  addEvidence,
  decide,
};
