// P2-SUP-4: reads the support SLA settings (hours, per-priority targets,
// institutional profile). Values live in the settings registry, not here.
import { getSetting } from '../settings/settings.service';
import {
  INSTITUTIONAL_PROFILE,
  SLA_PRIORITIES,
  SlaTarget,
  SlaTargets,
  SupportHours,
  dueTimesFor,
  hoursFromSettings,
} from './supportCase.sla';

export const loadHours = async (): Promise<SupportHours> =>
  hoursFromSettings(
    String(await getSetting('support.hoursStart')),
    String(await getSetting('support.hoursEnd')),
  );

const readTarget = async (
  p: 'urgent' | 'high' | 'normal' | 'low' | 'institutional',
): Promise<SlaTarget> => {
  const [firstReplyMinutes, resolutionMinutes] = await Promise.all([
    getSetting(`support.sla.${p}.firstReplyMinutes`),
    getSetting(`support.sla.${p}.resolutionMinutes`),
  ]);
  return { firstReplyMinutes: Number(firstReplyMinutes), resolutionMinutes: Number(resolutionMinutes) };
};

export const loadTargets = async (): Promise<SlaTargets> => {
  const rows = await Promise.all(SLA_PRIORITIES.map(readTarget));
  return Object.fromEntries(SLA_PRIORITIES.map((p, i) => [p, rows[i]])) as SlaTargets;
};

/** The institutional target, or null while the profile is switched off (CD-79). */
export const loadInstitutional = async (): Promise<SlaTarget | null> =>
  (await getSetting('support.sla.institutional.enabled')) ? readTarget('institutional') : null;

/**
 * Due times of a case counted from `from`; empty when settings cannot be read
 * (the sweep skips such cases).
 */
export const dueFor = async (
  from: Date,
  priority: string,
  opts: { profile?: string | null; pausedMinutes?: number } = {},
): Promise<{ firstResponseDueAt?: Date; resolutionDueAt?: Date }> => {
  try {
    const [hours, targets, institutional] = await Promise.all([
      loadHours(),
      loadTargets(),
      opts.profile === INSTITUTIONAL_PROFILE ? loadInstitutional() : Promise.resolve(null),
    ]);
    return dueTimesFor(from, priority, targets, hours, { ...opts, institutional });
  } catch (e) {
    console.error('Support SLA due times not set:', (e as Error)?.message);
    return {};
  }
};
