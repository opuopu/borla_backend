// P2-SUP-5 (CD-80): internal team tasks on a support case. Pure helpers only
// (types, team permissions, deadline and escalation-step maths); no database.
// Deadlines count in support-hour minutes (08:00-20:00, support.hoursStart/End).
import { SupportHours, addBusinessMinutes } from './supportCase.sla';

export const TEAMS = ['finance', 'operations', 'fraud_risk', 'compliance', 'technical'] as const;
export type Team = (typeof TEAMS)[number];

/** Each type is one CD-80 row; its acknowledge and action minutes are settings `support.task.<type>.*`. */
export const TASK_TYPES = [
  'finance_routine',
  'finance_manual_refund',
  'operations_active_pickup',
  'operations_other',
  'fraud_urgent',
  'fraud_non_urgent',
  'compliance_minor',
  'compliance_serious',
  'technical_diagnosis',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TEAM_OF_TYPE: Record<TaskType, Team> = {
  finance_routine: 'finance',
  finance_manual_refund: 'finance',
  operations_active_pickup: 'operations',
  operations_other: 'operations',
  fraud_urgent: 'fraud_risk',
  fraud_non_urgent: 'fraud_risk',
  compliance_minor: 'compliance',
  compliance_serious: 'compliance',
  technical_diagnosis: 'technical',
};

/** The permission that makes a user a member of a team (any holder may acknowledge and complete). */
export const TEAM_PERMISSION: Record<Team, string> = {
  finance: 'finance.reports:do',
  operations: 'jobs.assign:do',
  fraud_risk: 'risk.alerts:do',
  compliance: 'disposal.evidence:do',
  technical: 'settings.technical:do',
};

export const TASK_STATUSES = ['open', 'acknowledged', 'completed', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const ACTIVE_TASK_STATUSES: TaskStatus[] = ['open', 'acknowledged'];

export const TASK_EVENT = {
  created: 'task_created',
  acknowledged: 'task_acknowledged',
  completed: 'task_completed',
  cancelled: 'task_cancelled',
  escalated: 'task_escalated',
  safetyAlert: 'task_safety_alert',
} as const;

export const isTeamMember = (permissions: { has(key: string): boolean }, team: Team) =>
  permissions.has(TEAM_PERMISSION[team]);

/** Teams a user may work, from the permission set. */
export const teamsOf = (permissions: { has(key: string): boolean }): Team[] =>
  TEAMS.filter(t => isTeamMember(permissions, t));

/** Urgent safety cases skip the escalation ladder (CD-80): everyone is alerted at once. */
export const isUrgentSafety = (c: { category: string; priority: string }) =>
  c.category === 'safety' && c.priority === 'urgent';

/** "id1, id2" setting value to a list of valid ObjectIds; anything else is ignored. */
export const parseIdList = (v: unknown): string[] =>
  Array.from(
    new Set(
      String(v ?? '')
        .split(/[\s,;]+/)
        .map(s => s.trim())
        .filter(s => /^[a-f\d]{24}$/i.test(s)),
    ),
  );

// ---- deadlines and the escalation ladder -----------------------------------

export type LadderConfig = { warnPercent: number; managerMinutes: number };

export const taskDeadlines = (
  from: Date,
  ackMinutes: number,
  actionMinutes: number,
  hours: SupportHours,
) => ({
  ackDueAt: addBusinessMinutes(from, ackMinutes, hours),
  actionDueAt: addBusinessMinutes(from, actionMinutes, hours),
});

/**
 * Instants of the three ladder steps of one clock, in support hours:
 * 1 = warnPercent of the allocated time (team lead), 2 = the deadline (team lead
 * and CX Supervisor), 3 = managerMinutes after the deadline (Operations Manager).
 */
export const ladderTimes = (from: Date, allocatedMinutes: number, hours: SupportHours, cfg: LadderConfig) => {
  const warnAt = addBusinessMinutes(from, Math.floor((allocatedMinutes * cfg.warnPercent) / 100), hours);
  const breachAt = addBusinessMinutes(from, allocatedMinutes, hours);
  const managerAt = addBusinessMinutes(breachAt, cfg.managerMinutes, hours);
  return [warnAt, breachAt, managerAt] as const;
};

/** Highest ladder step due at `now` (0 = none yet). */
export const stepDue = (times: readonly Date[], now: Date): number =>
  times.reduce((n, t, i) => (t.getTime() <= now.getTime() ? i + 1 : n), 0);

export type EscalationStep = 1 | 2 | 3;

/** Steps still to fire, in order: from the recorded step up to the one due. */
export const stepsToFire = (recorded: number, due: number): EscalationStep[] => {
  const out: EscalationStep[] = [];
  for (let s = recorded + 1; s <= Math.min(due, 3); s++) out.push(s as EscalationStep);
  return out;
};
