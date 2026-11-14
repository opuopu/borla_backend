import { z } from 'zod';
import { CASE_CATEGORIES, CASE_CHANNELS, CASE_PRIORITIES, CASE_STATUSES } from './supportCase.constants';
import { SLA_STATES } from './supportCase.sla';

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
      slaState: z.enum(SLA_STATES).optional(),
      channel: z.enum(CASE_CHANNELS).optional(),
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

const score = z.number().int().min(1).max(5);
const csatZodSchema = z.object({
  params: idParam,
  body: z.object({ score, comment: z.string().trim().min(1).max(1000).optional() }).strict(),
});
const qaSampleZodSchema = z.object({
  query: z.object({ count: z.coerce.number().int().min(1).max(50).default(10) }).passthrough(),
});
const qaZodSchema = z.object({
  params: idParam,
  body: z.object({ score, note: z.string().trim().min(1).max(2000).optional() }).strict(),
});

const tplText = {
  title: z.string().trim().min(2).max(120),
  body: z.string().trim().min(1).max(2000),
};
const templateListZodSchema = z.object({
  query: z
    .object({
      category: z.enum(CASE_CATEGORIES).optional(),
      includeInactive: z.enum(['true', 'false']).optional(),
    })
    .passthrough(),
});
const templateCreateZodSchema = z.object({
  body: z.object({ ...tplText, category: z.enum(CASE_CATEGORIES).optional() }).strict(),
});
const templateUpdateZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      title: tplText.title.optional(),
      body: tplText.body.optional(),
      category: z.enum(CASE_CATEGORIES).nullable().optional(),
      active: z.boolean().optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to update'),
});
const templateRenderZodSchema = z.object({
  params: idParam,
  body: z.object({ caseId: objectId }).strict(),
});

// P2-SUP-3
const emailOutZodSchema = z.object({
  params: idParam,
  body: z.object({ body: z.string().trim().min(1).max(10_000), templateId: objectId.optional() }).strict(),
});
const callZodSchema = z.object({
  body: z
    .object({
      phone: z.string().trim().min(5).max(30),
      direction: z.enum(['in', 'out']),
      durationSeconds: z.number().int().min(0).max(86_400),
      summary: z.string().trim().min(1).max(2000),
      caseId: objectId.optional(),
    })
    .strict(),
});
// Provider-agnostic inbound mail; size limits keep a hostile sender cheap to refuse.
const inboundEmailZodSchema = z.object({
  body: z
    .object({
      from: z.string().trim().min(3).max(320),
      subject: z.string().trim().max(300).default(''),
      text: z.string().max(20_000).default(''),
      messageId: z.string().trim().min(1).max(300),
      inReplyTo: z.string().trim().max(300).optional(),
    })
    .strict(),
});
const inboxZodSchema = z.object({
  query: z
    .object({
      channel: z.enum(CASE_CHANNELS).optional(),
      status: z.enum(CASE_STATUSES).optional(),
      slaState: z.enum(SLA_STATES).optional(),
      assigneeId: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
      ...listPaging,
    })
    .passthrough(),
});

export const supportCaseValidations = {
  emailOutZodSchema,
  callZodSchema,
  inboundEmailZodSchema,
  inboxZodSchema,
  csatZodSchema,
  qaSampleZodSchema,
  qaZodSchema,
  templateListZodSchema,
  templateCreateZodSchema,
  templateUpdateZodSchema,
  templateRenderZodSchema,
  openCaseZodSchema,
  myCasesZodSchema,
  idZodSchema,
  listCasesZodSchema,
  assignZodSchema,
  statusZodSchema,
  priorityZodSchema,
  noteZodSchema,
};
