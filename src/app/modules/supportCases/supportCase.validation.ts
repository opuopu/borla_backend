import { z } from 'zod';
import { CASE_CATEGORIES, CASE_PRIORITIES, CASE_STATUSES } from './supportCase.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParam = z.object({ id: objectId });

const openCaseZodSchema = z.object({
  body: z
    .object({
      chatId: objectId,
      category: z.enum(CASE_CATEGORIES),
      subject: z.string().trim().min(3).max(200),
      bookingId: objectId.optional(),
    })
    .strict(),
});

const listPaging = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};

const myCasesZodSchema = z.object({ query: z.object(listPaging).passthrough() });
const idZodSchema = z.object({ params: idParam });

const listCasesZodSchema = z.object({
  query: z
    .object({
      status: z.enum(CASE_STATUSES).optional(),
      priority: z.enum(CASE_PRIORITIES).optional(),
      category: z.enum(CASE_CATEGORIES).optional(),
      assigneeId: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
      requesterId: objectId.optional(),
      chatId: objectId.optional(),
      ...listPaging,
    })
    .passthrough(),
});

const assignZodSchema = z.object({
  params: idParam,
  body: z.object({ assigneeId: objectId.nullable() }).strict(),
});

const statusZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      status: z.enum(CASE_STATUSES),
      note: z.string().trim().min(1).max(2000).optional(),
    })
    .strict(),
});

const priorityZodSchema = z.object({
  params: idParam,
  body: z.object({ priority: z.enum(CASE_PRIORITIES) }).strict(),
});

const noteZodSchema = z.object({
  params: idParam,
  body: z.object({ text: z.string().trim().min(1).max(2000) }).strict(),
});

export const supportCaseValidations = {
  openCaseZodSchema,
  myCasesZodSchema,
  idZodSchema,
  listCasesZodSchema,
  assignZodSchema,
  statusZodSchema,
  priorityZodSchema,
  noteZodSchema,
};
