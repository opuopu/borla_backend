import { z } from 'zod';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID format');
const note = z.string().trim().max(500, 'Note cannot exceed 500 characters').optional();

export const CHAT_REPORT_REASONS = [
  'abusive',
  'harassment',
  'spam',
  'inappropriate_image',
  'other',
] as const;

export const chatSafetyValidations = {
  report: z.object({
    body: z.object({
      bookingId: objectId,
      messageId: objectId.optional(),
      reason: z.enum(CHAT_REPORT_REASONS),
      note,
    }),
  }),
  block: z.object({ body: z.object({ userId: objectId }) }),
  unblock: z.object({ params: z.object({ userId: objectId }) }),
  list: z.object({
    query: z.object({
      status: z.enum(['open', 'reviewed', 'actioned']).optional(),
      page: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().positive().max(100).optional(),
    }),
  }),
  review: z.object({
    params: z.object({ id: objectId }),
    body: z.object({ status: z.enum(['reviewed', 'actioned']), note }),
  }),
};
