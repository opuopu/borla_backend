// BO-3 (CD-132): Business Development register. Stages and their order.

export const BD_STAGES = [
  'new',
  'qualified',
  'discovery',
  'proposal',
  'negotiation',
  'won',
  'lost',
  'onboarding',
  'active',
] as const;
export type BdStage = (typeof BD_STAGES)[number];

/** Stages still in the pipeline (not decided yet). */
export const BD_OPEN_STAGES = ['new', 'qualified', 'discovery', 'proposal', 'negotiation'] as const;
export type BdOpenStage = (typeof BD_OPEN_STAGES)[number];
/** Stages that count as a win for the win rate. */
export const BD_WON_STAGES: BdStage[] = ['won', 'onboarding', 'active'];

export const BD_TYPES = ['institutional', 'partner', 'expansion'] as const;
export const BD_LAWFUL_BASES = ['consent', 'legitimate_interest', 'contract'] as const;

export const isOpenStage = (stage: string): stage is BdOpenStage =>
  (BD_OPEN_STAGES as readonly string[]).includes(stage);

/**
 * Allowed moves. An open stage may move to any other open stage, to won or to
 * lost; won -> onboarding -> active; lost may be reopened as new. A won deal
 * can still be recorded as lost before it is active.
 */
export const canMoveStage = (from: string, to: string): boolean => {
  if (from === to) return false;
  if (isOpenStage(from)) return isOpenStage(to) || to === 'won' || to === 'lost';
  if (from === 'won') return to === 'onboarding' || to === 'lost';
  if (from === 'onboarding') return to === 'active' || to === 'lost';
  if (from === 'lost') return to === 'new';
  return false;
};
