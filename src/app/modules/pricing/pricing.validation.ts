import { z } from 'zod';
import { SIMULATION_MAX_DAYS } from './pricing.simulation';

// Same ranges as the settings registry (settings.constants.ts).
const simulateZodSchema = z.object({
  body: z
    .object({
      standardBagPricePesewas: z.number().int().min(100).max(1_000_000).optional(),
      commissionBps: z.number().int().min(0).max(10_000).optional(),
      taxBps: z.number().int().min(0).max(5_000).optional(),
      days: z.number().int().min(1).max(SIMULATION_MAX_DAYS).optional(),
    })
    .strict(),
});

export const pricingValidations = { simulateZodSchema };
