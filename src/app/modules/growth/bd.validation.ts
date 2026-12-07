import { z } from 'zod';
import { BD_LAWFUL_BASES, BD_STAGES, BD_TYPES } from './bd.constants';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');
const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const dateTime = z.string().datetime({ offset: true }).or(z.string().date());
// Integer pesewas; the cap keeps the value inside a 32-bit Int.
const pesewas = z.number().int().min(0).max(2_000_000_000);

const fields = {
  organisation: text(200),
  contactName: optionalText(120),
  contactPhone: optionalText(30),
  contactEmail: z.string().trim().email().max(200).nullable().optional(),
  lawfulBasis: z.enum(BD_LAWFUL_BASES),
  consentNote: optionalText(500),
  source: text(120),
  zoneId: objectId.nullable().optional(),
  type: z.enum(BD_TYPES),
  ownerId: objectId.optional(),
  nextAction: optionalText(300),
  nextActionAt: dateTime.nullable().optional(),
  estimatedMonthlyValuePesewas: pesewas.nullable().optional(),
  notes: optionalText(2000),
  institutionId: optionalText(64),
};

const createZodSchema = z.object({ body: z.object(fields).strict() });

const updateZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object(fields)
    .partial()
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to change'),
});

const stageZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      stage: z.enum(BD_STAGES),
      lossReason: optionalText(500),
      note: optionalText(500),
    })
    .strict(),
});

const idZodSchema = z.object({ params: z.object({ id: objectId }) });

const revealZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ reason: z.string().trim().min(5).max(300) }).strict(),
});

const listZodSchema = z.object({
  query: z
    .object({
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      stage: z.enum(BD_STAGES).optional(),
      type: z.enum(BD_TYPES).optional(),
      zoneId: objectId.optional(),
      ownerId: objectId.optional(),
      overdue: z.enum(['true', 'false']).optional(),
      search: z.string().trim().max(100).optional(),
    })
    .passthrough(),
});

const summaryZodSchema = z.object({
  query: z
    .object({
      type: z.enum(BD_TYPES).optional(),
      zoneId: objectId.optional(),
      ownerId: objectId.optional(),
    })
    .passthrough(),
});

const retentionQueryZodSchema = z.object({
  query: z
    .object({
      from: dateTime.optional(),
      to: dateTime.optional(),
      zoneId: objectId.optional(),
      period: z.enum(['week', 'month']).optional(),
    })
    .passthrough(),
});

export const growthValidations = {
  createZodSchema,
  updateZodSchema,
  stageZodSchema,
  idZodSchema,
  revealZodSchema,
  listZodSchema,
  summaryZodSchema,
  retentionQueryZodSchema,
};
