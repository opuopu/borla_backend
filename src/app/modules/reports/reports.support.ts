// P2-SUP-14 (CD-90, BB-13): contacts, repeat contacts and follow-up breaches for the
// support report, per day, per category and per agent. Counted from case events (created,
// reopened, repeat_contact, follow_up_breach) by event day, so the figures follow the
// history, not the case's current state. The agent is the case's current owner.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { CASE_EVENT } from '../supportCases/supportCase.constants';
import { MAX_ROWS } from './reports.constants';

const CHUNK = 500;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export type ContactEvent = { caseId: string; kind: string; createdAt: Date };
export type ContactCase = { category: string; assigneeId: string | null };

export type ContactCounts = { contacts: number; repeatContacts: number; followUpBreaches: number };
export type ContactBreakdownRow = ContactCounts & { repeatRatePercent: number | null };

const zero = (): ContactCounts => ({ contacts: 0, repeatContacts: 0, followUpBreaches: 0 });

/** Repeat contacts per hundred contacts, one decimal; null without contacts. */
export const repeatRate = (c: ContactCounts) =>
  c.contacts > 0 ? Math.round((c.repeatContacts / c.contacts) * 1000) / 10 : null;

const slot = (m: Map<string, ContactCounts>, key: string) => {
  let row = m.get(key);
  if (!row) {
    row = zero();
    m.set(key, row);
  }
  return row;
};

const bump = (row: ContactCounts, kind: string) => {
  if (kind === CASE_EVENT.created || kind === CASE_EVENT.reopened) row.contacts += 1;
  else if (kind === CASE_EVENT.repeatContact) row.repeatContacts += 1;
  else if (kind === CASE_EVENT.followUpBreach) row.followUpBreaches += 1;
};

/** Per-day, per-category and per-agent counts of the events whose case is in `cases`. */
export const aggregateContacts = (
  events: ContactEvent[],
  cases: Map<string, ContactCase>,
  days: string[],
) => {
  const byDay: Record<string, ContactCounts> = Object.fromEntries(days.map(d => [d, zero()]));
  const byCategory = new Map<string, ContactCounts>();
  const byAgent = new Map<string, ContactCounts>();
  for (const e of events) {
    const c = cases.get(e.caseId);
    if (!c) continue;
    const day = byDay[dayOf(e.createdAt)];
    if (!day) continue;
    bump(day, e.kind);
    bump(slot(byCategory, c.category), e.kind);
    bump(slot(byAgent, c.assigneeId ?? 'unassigned'), e.kind);
  }
  return { byDay, byCategory, byAgent };
};

const withRate = (m: Map<string, ContactCounts>) =>
  [...m.entries()]
    .map(([key, v]) => ({ key, ...v, repeatRatePercent: repeatRate(v) }))
    .sort((a, b) => b.contacts - a.contacts || a.key.localeCompare(b.key));

/** Loads the events of the window and the cases they belong to (zone-scoped when `zones` is set). */
export const loadContactStats = async (
  zones: string[] | null,
  range: { start: Date; endExclusive: Date; days: string[] },
) => {
  const events = await prisma.supportCaseEvent.findMany({
    where: {
      kind: { in: [CASE_EVENT.created, CASE_EVENT.reopened, CASE_EVENT.repeatContact, CASE_EVENT.followUpBreach] },
      createdAt: { gte: range.start, lt: range.endExclusive },
    },
    select: { caseId: true, kind: true, createdAt: true },
    take: MAX_ROWS + 1,
  });
  if (events.length > MAX_ROWS) {
    throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, 'Too much data for this range; choose a shorter range');
  }
  const ids = [...new Set(events.map(e => e.caseId))];
  const cases = new Map<string, ContactCase>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = await prisma.supportCase.findMany({
      where: { id: { in: ids.slice(i, i + CHUNK) }, ...(zones ? { zoneId: { in: zones } } : {}) },
      select: { id: true, category: true, assigneeId: true },
    });
    for (const c of part) cases.set(c.id, { category: c.category, assigneeId: c.assigneeId });
  }
  return aggregateContacts(events, cases, range.days);
};

/** Breakdown tables for the support report (agent names looked up here, ids kept). */
export const contactBreakdowns = async (stats: Awaited<ReturnType<typeof loadContactStats>>) => {
  const agents = withRate(stats.byAgent);
  const ids = agents.map(a => a.key).filter(k => k !== 'unassigned');
  const users = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    : [];
  const names = new Map(users.map(u => [u.id, u.name]));
  return {
    byCategory: withRate(stats.byCategory).map(({ key, ...r }) => ({ category: key, ...r })),
    byAgent: agents.map(({ key, ...r }) => ({
      agentId: key === 'unassigned' ? null : key,
      agentName: key === 'unassigned' ? 'Unassigned' : (names.get(key) ?? null),
      ...r,
    })),
  };
};
