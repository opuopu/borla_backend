// P2-SUP-2: reply templates with {customerName} and {jobNumber} placeholders.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { renderTemplate } from './supportCase.sla';

type Actor = { userId: string; role: string; ip?: string | null };

const rec = (actor: Actor, access: Access, action: string, id: string, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_template',
    entityId: id,
    before: null,
    after,
    ip: actor.ip,
  });

/** Agents see active templates; CXS (`support.escalations:do`) may ask for all. */
const list = async (q: { category?: string; includeInactive?: boolean }, access: Access) => {
  const manager = access.permissions.has('support.escalations:do');
  return prisma.supportTemplate.findMany({
    where: {
      ...(manager && q.includeInactive ? {} : { active: true }),
      ...(q.category ? { category: q.category } : {}),
    },
    orderBy: [{ category: 'asc' }, { title: 'asc' }],
    take: 200,
  });
};

const create = async (
  input: { title: string; body: string; category?: string },
  actor: Actor,
  access: Access,
) => {
  const t = await prisma.supportTemplate.create({
    data: { ...input, category: input.category ?? null, createdById: actor.userId },
  });
  await rec(actor, access, 'support.template_created', t.id, { title: t.title });
  return t;
};

const update = async (
  id: string,
  input: { title?: string; body?: string; category?: string | null; active?: boolean },
  actor: Actor,
  access: Access,
) => {
  const found = await prisma.supportTemplate.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new AppError(httpStatus.NOT_FOUND, 'Template not found');
  const t = await prisma.supportTemplate.update({
    where: { id },
    data: { ...input, updatedById: actor.userId },
  });
  await rec(actor, access, 'support.template_updated', id, { fields: Object.keys(input) });
  return t;
};

/** Delete is a soft one (active=false): old case events may have used the text. */
const remove = async (id: string, actor: Actor, access: Access) =>
  update(id, { active: false }, actor, access);

const render = async (id: string, caseId: string, access: Access) => {
  const t = await prisma.supportTemplate.findFirst({ where: { id, active: true } });
  if (!t) throw new AppError(httpStatus.NOT_FOUND, 'Template not found');
  const c = await prisma.supportCase.findUnique({
    where: { id: caseId },
    select: { zoneId: true, requesterId: true, jobNumber: true },
  });
  if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (c.zoneId) accessHelpers.assertZoneAccess(access, c.zoneId);
  const user = c.requesterId
    ? await prisma.user.findFirst({ where: { id: c.requesterId }, select: { name: true } })
    : null;
  return renderTemplate(t.body, { customerName: user?.name, jobNumber: c.jobNumber });
};

export const supportTemplateServices = { list, create, update, remove, render };
