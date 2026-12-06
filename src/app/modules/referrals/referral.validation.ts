import { z } from 'zod';

const referralHistoryQueryZodSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().positive().max(100).optional(),
  }),
});

export const referralValidations = {
  referralHistoryQueryZodSchema,
};

const referralAdminQueryZodSchema = z.object({
  query: z
    .object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      type: z.enum(['customer', 'rider']).optional(),
      status: z.enum(['pending', 'qualified']).optional(),
      search: z.string().trim().min(1).max(80).optional(),
      from: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
      to: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
    })
    .passthrough(),
});

export const referralAdminValidations = { referralAdminQueryZodSchema };
