import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const overviewZodSchema = z.object({
  query: z
    .object({
      zoneId: objectId.optional(),
      from: z.string().max(40).optional(),
      to: z.string().max(40).optional(),
    })
    .passthrough(),
});

const actionsZodSchema = z.object({
  query: z.object({ zoneId: objectId.optional() }).passthrough(),
});

export const kpiValidations = { overviewZodSchema, actionsZodSchema };
