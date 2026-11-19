import { z } from 'zod';
import { AGENT_SOURCES, CONSENT_CHANNELS, CONSENT_PURPOSES, CONSENT_STATUSES } from './consent.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const change = z
  .object({
    purpose: z.enum(CONSENT_PURPOSES),
    channel: z.enum(CONSENT_CHANNELS),
    status: z.enum(CONSENT_STATUSES),
  })
  .strict();

const consents = z.array(change).min(1).max(CONSENT_PURPOSES.length * CONSENT_CHANNELS.length);
const preferredChannels = z.array(z.enum(CONSENT_CHANNELS)).min(1).max(CONSENT_CHANNELS.length);

const updateMineZodSchema = z.object({
  body: z
    .object({ consents: consents.optional(), preferredChannels: preferredChannels.optional() })
    .strict()
    .refine(b => b.consents || b.preferredChannels, 'Nothing to update'),
});

const historyZodSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

const recordByAgentZodSchema = z.object({
  params: z.object({ userId: objectId }),
  body: z
    .object({
      caseId: objectId,
      source: z.enum(AGENT_SOURCES),
      reason: z.string().trim().min(5).max(500),
      consents: consents.optional(),
      preferredChannels: preferredChannels.optional(),
    })
    .strict()
    .refine(b => b.consents || b.preferredChannels, 'Nothing to record'),
});

export const consentValidations = { updateMineZodSchema, historyZodSchema, recordByAgentZodSchema };
