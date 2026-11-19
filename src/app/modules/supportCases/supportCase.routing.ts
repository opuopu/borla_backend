// P2-SUP-6 (CD-83): pure routing helpers for support case assignment. No database.
// Order: urgency (which case first) -> category/skill -> zone -> agent
// availability -> current workload. Caps (settings) skip an agent entirely.

export type RoutingCandidate = {
  userId: string;
  available: boolean;
  /** Case categories the agent covers; empty = any. */
  skills: string[];
  /** Zones the agent prefers or covers; empty = any zone the staff access allows. */
  zoneIds: string[];
  /** Staff access scope: null = all zones. */
  scopeZoneIds: string[] | null;
  active: number;
  urgent: number;
};

export type RoutedCase = {
  category: string;
  priority: string;
  zoneId: string | null;
  returnedFromId?: string | null;
};

export type AssignmentCaps = { maxActive: number; maxUrgent: number };

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Queue order: urgent first, then oldest first. */
export const sortQueue = <T extends { priority: string; createdAt: Date }>(cases: T[]): T[] =>
  [...cases].sort(
    (a, b) =>
      (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );

/** True when taking this case would put the agent over a cap. */
export const atCap = (c: Pick<RoutingCandidate, 'active' | 'urgent'>, priority: string, caps: AssignmentCaps) =>
  c.active >= caps.maxActive || (priority === 'urgent' && c.urgent >= caps.maxUrgent);

/** Skill (category), zone scope and availability are hard filters; caps are checked here too. */
export const isEligible = (c: RoutingCandidate, k: RoutedCase, caps: AssignmentCaps) => {
  if (!c.available) return false;
  if (k.returnedFromId && c.userId === k.returnedFromId) return false;
  if (atCap(c, k.priority, caps)) return false;
  if (c.skills.length && !c.skills.includes(k.category)) return false;
  if (k.zoneId) {
    if (c.scopeZoneIds && !c.scopeZoneIds.includes(k.zoneId)) return false;
    if (c.zoneIds.length && !c.zoneIds.includes(k.zoneId)) return false;
  }
  return true;
};

/** Best eligible agent: exact skill, then exact zone, then least loaded; ties by id. */
export const pickAgent = (
  candidates: RoutingCandidate[],
  k: RoutedCase,
  caps: AssignmentCaps,
): RoutingCandidate | null => {
  const rank = (c: RoutingCandidate) => [
    c.skills.length ? 0 : 1,
    k.zoneId && c.zoneIds.includes(k.zoneId) ? 0 : 1,
    c.active,
    c.urgent,
  ];
  const eligible = candidates.filter(c => isEligible(c, k, caps));
  eligible.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
  });
  return eligible[0] ?? null;
};
