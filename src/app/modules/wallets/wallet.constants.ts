// Hubtel send-money channels a rider can be paid on (P1-MON-5).
export const PAYOUT_CHANNELS = ['mtn-gh', 'vodafone-gh', 'tigo-gh'] as const;
export type PayoutChannel = (typeof PAYOUT_CHANNELS)[number];

export const isPayoutChannel = (value: unknown): value is PayoutChannel =>
  typeof value === 'string' && (PAYOUT_CHANNELS as readonly string[]).includes(value);

// Existing top-up floor (GHS 1.00). There is no settings key for a top-up
// minimum yet; this is the value the service has always enforced.
export const TOP_UP_MINIMUM_PESEWAS = 100;
