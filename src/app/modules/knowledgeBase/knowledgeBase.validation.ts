import { z } from 'zod';
import { KB_AUDIENCES, KB_CATEGORIES, KB_DEFAULT_LANGUAGE, KB_MAX_TAGS, KB_STATUSES } from './knowledgeBase.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParam = z.object({ id: objectId });

const language = z.string().trim().toLowerCase().regex(/^[a-z]{2,3}(-[a-z]{2,4})?$/, 'Invalid language code');
const tags = z
  .array(z.string().trim().toLowerCase().min(1).max(40))
  .max(KB_MAX_TAGS)
  .transform(t => Array.from(new Set(t)));
const fields = {
  title: z.string().trim().min(3).max(160),
  body: z.string().trim().min(1).max(20_000),
};
const paging = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};
const search = {
  q: z.string().trim().min(1).max(100).optional(),
  category: z.enum(KB_CATEGORIES).optional(),
  language: language.optional(),
  ...paging,
};

const staffListZodSchema = z.object({
  query: z.object({ ...search, audience: z.enum(KB_AUDIENCES).optional(), status: z.enum(KB_STATUSES).optional() }).passthrough(),
});
const customerListZodSchema = z.object({ query: z.object(search).passthrough() });
const createZodSchema = z.object({
  body: z
    .object({
      ...fields,
      category: z.enum(KB_CATEGORIES),
      audience: z.enum(KB_AUDIENCES),
      tags: tags.default([]),
      language: language.default(KB_DEFAULT_LANGUAGE),
    })
    .strict(),
});
const updateZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      title: fields.title.optional(),
      body: fields.body.optional(),
      category: z.enum(KB_CATEGORIES).optional(),
      audience: z.enum(KB_AUDIENCES).optional(),
      tags: tags.optional(),
      language: language.optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to update'),
});
const idZodSchema = z.object({ params: idParam });
const versionZodSchema = z.object({
  params: z.object({ id: objectId, version: z.coerce.number().int().min(1) }),
});
const relatedZodSchema = z.object({ params: z.object({ caseId: objectId }) });

export const knowledgeBaseValidations = {
  staffListZodSchema,
  customerListZodSchema,
  createZodSchema,
  updateZodSchema,
  idZodSchema,
  versionZodSchema,
  relatedZodSchema,
};
