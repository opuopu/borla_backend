import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const reason = z.string().trim().min(5).max(500);

const listRefundsZodSchema = z.object({
  query: z
    .object({
      status: z.string().max(40).optional(),
      kind: z.string().max(40).optional(),
      bookingId: objectId.optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const createRefundZodSchema = z.object({
  body: z
    .object({
      bookingId: objectId,
      amountPesewas: z.number().int().positive(),
      reason,
      idempotencyKey: z.string().trim().min(8).max(100),
    })
    .strict(),
});

const requestApprovalZodSchema = z.object({
  body: z.object({ reason, idempotencyKey: z.string().trim().min(8).max(100) }).strict(),
});

const markPaidZodSchema = z.object({
  body: z.object({ providerReference: z.string().trim().min(3).max(120) }).strict(),
});

// P1-MON-HUB4: close of a "nothing left to refund" refund (maker step).
const closeConfirmedZodSchema = z.object({
  body: z
    .object({
      providerEvidence: z.string().trim().min(3).max(120),
      note: reason,
      idempotencyKey: z.string().trim().min(8).max(100),
    })
    .strict(),
});

const rejectZodSchema = z.object({ body: z.object({ reason }).strict() });

export const refundValidations = {
  listRefundsZodSchema,
  createRefundZodSchema,
  requestApprovalZodSchema,
  markPaidZodSchema,
  closeConfirmedZodSchema,
  rejectZodSchema,
};
