import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const assignZodSchema = z.object({
  params: z.object({ userId: objectId }),
  body: z
    .object({
      profiles: z.array(z.string().min(2).max(10)).max(6),
      zoneIds: z.array(objectId).max(100).optional(),
      allZones: z.boolean().optional(),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
});

const deputyZodSchema = z.object({
  params: z.object({ userId: objectId }),
  body: z
    .object({
      isDeputy: z.boolean(),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
});

const twoFactorResetZodSchema = z.object({
  params: z.object({ userId: objectId }),
  // SEC-FIX-4: a reason is always required (at least 10 characters).
  body: z.object({ reason: z.string().trim().min(10).max(500) }).strict(),
});

export const accessValidations = {
  assignZodSchema,
  deputyZodSchema,
  twoFactorResetZodSchema,
};
