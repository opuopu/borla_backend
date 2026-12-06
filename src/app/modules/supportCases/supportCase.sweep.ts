// P2-SUP-2: minute sweep that marks SLA breaches once per case and kind. Every
// mark is a conditional update (`...BreachedAt` still null), so it is safe on
// every pod without a scheduled_runs claim.
import { unset } from '../../utils/unset';
import prisma from '../../shared/prisma';
import { notificationService } from '../notifications/notification.service';
import { CASE_EVENT, OPEN_STATUSES, SLA_PROFILE } from './supportCase.constants';
import { raisePriority } from './supportCase.sla';

type Kind = 'first_response' | 'resolution';

const notifyCxs = async (
  c: { id: string; caseNumber: string },
  kind: Kind,
  priority: string,
) => {
  const staff = await prisma.staffAccess.findMany({
    where: { profiles: { has: SLA_PROFILE } },
    select: { userId: true },
    take: 50,
  });
  if (!staff.length) return;
  await notificationService.createNotificationForUsers(
    staff.map(s => s.userId),
    {
      type: 'sla_breach',
      title: 'Support SLA breached',
      message: `Case ${c.caseNumber} missed its ${kind === 'first_response' ? 'first response' : 'resolution'} target. Priority is now ${priority}.`,
      data: { caseId: c.id, caseNumber: c.caseNumber, kind, priority },
    },
  );
};

const markBreach = async (c: { id: string; caseNumber: string; priority: string }, kind: Kind, now: Date) => {
  const next = raisePriority(c.priority);
  const field = kind === 'first_response' ? 'firstResponseBreachedAt' : 'resolutionBreachedAt';
  const res = await prisma.supportCase.updateMany({
    where: {
      id: c.id,
      status: { in: OPEN_STATUSES },
      AND: [
        unset(field),
        // The pause stops the resolution clock only (CD-82).
        ...(kind === 'resolution' ? [unset('pausedAt')] : []),
        kind === 'first_response' ? unset('firstResponseAt') : unset('resolvedAt'),
      ],
    },
    data: { [field]: now, priority: next },
  });
  if (res.count !== 1) return false;
  await prisma.supportCaseEvent.create({
    data: {
      caseId: c.id,
      kind: CASE_EVENT.slaBreach,
      data: { kind, priorityFrom: c.priority, priorityTo: next } as never,
    },
  });
  try {
    await notifyCxs(c, kind, next);
  } catch (e) {
    console.error('SLA breach notification failed:', (e as Error)?.message);
  }
  return true;
};

/** Marks breaches that are due at `now`; returns how many were newly marked. */
export const runSlaSweep = async (now = new Date()) => {
  let marked = 0;
  const base = { status: { in: OPEN_STATUSES } };
  const first = await prisma.supportCase.findMany({
    where: {
      ...base,
      AND: [unset('firstResponseAt'), unset('firstResponseBreachedAt')],
      firstResponseDueAt: { lte: now },
    },
    select: { id: true, caseNumber: true, priority: true },
    take: 200,
  });
  for (const c of first) if (await markBreach(c, 'first_response', now)) marked++;

  const resolution = await prisma.supportCase.findMany({
    where: {
      ...base,
      AND: [unset('pausedAt'), unset('resolvedAt'), unset('resolutionBreachedAt')],
      resolutionDueAt: { lte: now },
    },
    select: { id: true, caseNumber: true, priority: true },
    take: 200,
  });
  for (const c of resolution) if (await markBreach(c, 'resolution', now)) marked++;
  return marked;
};
