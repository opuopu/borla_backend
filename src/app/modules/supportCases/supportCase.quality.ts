// P2-SUP-2: CSAT (customer) and QA review (CXS) on a case.
import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { CASE_EVENT, CSAT_WINDOW_DAYS, QA_SAMPLE_DAYS } from './supportCase.constants';

const DAY = 86_400_000;

type Actor = { userId: string; role: string; ip?: string | null };

/** The customer's rating window: 7 days after the case was resolved or closed. */
export const csatWindowOpen = (
  c: { status: string; resolvedAt: Date | null; closedAt: Date | null },
  now = new Date(),
) => {
  if (c.status !== 'resolved' && c.status !== 'closed') return false;
  const ends = Math.max(c.resolvedAt?.getTime() ?? 0, c.closedAt?.getTime() ?? 0);
  return ends > 0 && now.getTime() <= ends + CSAT_WINDOW_DAYS * DAY;
};

const submitCsat = async (
  userId: string,
  id: string,
  input: { score: number; comment?: string },
  now = new Date(),
) => {
  const c = await prisma.supportCase.findFirst({
    where: { id, requesterId: userId },
    select: { id: true, status: true, resolvedAt: true, closedAt: true, csatScore: true },
  });
  if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (c.csatScore !== null) throw new AppError(httpStatus.CONFLICT, 'You already rated this case');
  if (c.status !== 'resolved' && c.status !== 'closed') {
    throw new AppError(httpStatus.BAD_REQUEST, 'You can rate a case once it is resolved');
  }
  if (!csatWindowOpen(c, now)) {
    throw new AppError(httpStatus.BAD_REQUEST, `The ${CSAT_WINDOW_DAYS}-day rating window has ended`);
  }
  const res = await prisma.supportCase.updateMany({
    where: { id, requesterId: userId, AND: [unset('csatScore')] },
    data: { csatScore: input.score, csatComment: input.comment ?? null, csatAt: now },
  });
  if (res.count === 0) throw new AppError(httpStatus.CONFLICT, 'You already rated this case');
  await prisma.supportCaseEvent.create({
    data: {
      caseId: id,
      kind: CASE_EVENT.csat,
      actorId: userId,
      actorRole: 'customer',
      data: { score: input.score } as never,
    },
  });
  return { id, csatScore: input.score, csatAt: now };
};

const shuffle = <T>(a: T[]): T[] => {
  const r = [...a];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
};

/** Random closed cases of the last 7 days that have no QA review yet (same zone scope as cases). */
const qaSample = async (count: number, access: Access, now = new Date()) => {
  const f = accessHelpers.zoneFilter(access);
  const ids = await prisma.supportCase.findMany({
    where: {
      status: 'closed',
      closedAt: { gte: new Date(now.getTime() - QA_SAMPLE_DAYS * DAY) },
      AND: [unset('qaAt')],
      ...(f ? { OR: [{ zoneId: f }, { zoneId: null }, { zoneId: { isSet: false } }] } : {}),
    },
    select: { id: true },
    take: 500,
  });
  const picked = shuffle(ids).slice(0, count).map(c => c.id);
  if (!picked.length) return [];
  return prisma.supportCase.findMany({
    where: { id: { in: picked } },
    select: {
      id: true, caseNumber: true, category: true, priority: true, subject: true, assigneeId: true,
      chatId: true, closedAt: true, csatScore: true, firstResponseAt: true, createdAt: true,
    },
  });
};

const qaReview = async (
  id: string,
  input: { score: number; note?: string },
  actor: Actor,
  access: Access,
) => {
  const c = await prisma.supportCase.findUnique({ where: { id } });
  if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (c.zoneId) accessHelpers.assertZoneAccess(access, c.zoneId);
  if (c.status !== 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Only closed cases are reviewed');
  if (c.qaAt) throw new AppError(httpStatus.CONFLICT, 'This case already has a QA review');
  const now = new Date();
  const res = await prisma.supportCase.updateMany({
    where: { id, AND: [unset('qaAt')] },
    data: { qaScore: input.score, qaNote: input.note ?? null, qaById: actor.userId, qaAt: now },
  });
  if (res.count === 0) throw new AppError(httpStatus.CONFLICT, 'This case already has a QA review');
  await prisma.supportCaseEvent.create({
    data: {
      caseId: id,
      kind: CASE_EVENT.qa,
      actorId: actor.userId,
      actorRole: actor.role,
      data: { score: input.score } as never,
    },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.case_qa',
    entityType: 'support_case',
    entityId: id,
    before: null,
    after: { qaScore: input.score }, // the note text is not in the audit
    ip: actor.ip,
  });
  return { id, qaScore: input.score, qaAt: now };
};

export const supportQualityServices = { submitCsat, qaSample, qaReview };
