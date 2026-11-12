import { z } from 'zod';

const listAuditZodSchema = z.object({
  query: z
    .object({
      actorId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      action: z.string().max(100).optional(),
      entityType: z.string().max(100).optional(),
      entityId: z.string().max(100).optional(),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    })
    .passthrough(),
});

export const auditValidations = { listAuditZodSchema };
