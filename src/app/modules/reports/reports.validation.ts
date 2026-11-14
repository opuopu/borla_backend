import { z } from 'zod';
import { REPORT_KEYS } from './reports.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const readZodSchema = z.object({
  params: z.object({ key: z.enum(REPORT_KEYS) }),
  query: z
    .object({ zoneId: objectId.optional(), from: date.optional(), to: date.optional() })
    .passthrough(),
});

const snapshotsZodSchema = z.object({
  query: z
    .object({
      key: z.enum(REPORT_KEYS).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    })
    .passthrough(),
});

const downloadZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^\d{4}-\d{2}-\d{2}:[a-z]+$/) }),
});

export const reportValidations = { readZodSchema, snapshotsZodSchema, downloadZodSchema };
