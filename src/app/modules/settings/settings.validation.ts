import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid zone id');

// The value itself is checked against the setting's own rule in the service
// (settings.constants.ts); here only its JSON type is limited.
const publishSettingZodSchema = z.object({
  params: z.object({ key: z.string().min(1).max(100) }),
  body: z
    .object({
      value: z.union([z.number(), z.string().max(100), z.boolean()]),
      zoneId: objectId.optional(),
      effectiveFrom: z.string().datetime({ offset: true }).optional(),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
});

// P2-PRC-2: a governed change is proposed, then approved by a checker.
const proposeSettingZodSchema = z.object({
  params: z.object({ key: z.string().min(1).max(100) }),
  body: z
    .object({
      value: z.union([z.number(), z.string().max(100), z.boolean()]),
      zoneId: objectId.optional(),
      effectiveFrom: z.string().datetime({ offset: true }).optional(),
      reason: z.string().trim().min(5).max(500),
      // Also accepted as the Idempotency-Key header.
      idempotencyKey: z.string().min(8).max(100).optional(),
      // Ask the server to attach its simulation of this value (tariff keys only).
      simulation: z
        .object({ days: z.number().int().min(1).max(180).optional() })
        .strict()
        .optional(),
    })
    .strict(),
});

const zoneQueryZodSchema = z.object({
  query: z.object({ zoneId: objectId.optional() }).passthrough(),
});

export const settingsValidations = {
  publishSettingZodSchema,
  proposeSettingZodSchema,
  zoneQueryZodSchema,
};
