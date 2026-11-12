import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const createApprovalZodSchema = z.object({
  body: z
    .object({
      type: z.string().min(3).max(60),
      payload: z.record(z.string(), z.unknown()),
      amountPesewas: z.number().int().min(1).max(1_000_000_000).optional(),
      entityType: z.string().max(60).optional(),
      entityId: z.string().max(60).optional(),
      reason: z.string().trim().min(5).max(500),
      // Also accepted as the Idempotency-Key header.
      idempotencyKey: z.string().min(8).max(100).optional(),
    })
    .strict(),
});

const idParamZodSchema = z.object({ params: z.object({ id: objectId }) });

const decisionZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({ reason: z.string().trim().min(3).max(500).optional() })
    .strict()
    .optional(),
});

const listApprovalZodSchema = z.object({
  query: z
    .object({
      status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXECUTED']).optional(),
      type: z.string().max(60).optional(),
      mine: z.enum(['true', 'false']).optional(),
      entityType: z.string().max(60).optional(),
      entityId: z.string().max(60).optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

export const approvalValidations = {
  createApprovalZodSchema,
  idParamZodSchema,
  decisionZodSchema,
  listApprovalZodSchema,
};
