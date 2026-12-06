import { z } from 'zod';
import { FLAG_SEVERITY, MAX_JOBS_PER_TRIP, TRIP_STATUSES } from './disposal.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParam = z.object({ id: objectId });

// Multipart fields arrive as strings, so numbers and flags are coerced.
const fix = {
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
  isMockLocation: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform(v => v === true || v === 'true')
    .optional(),
};

const startTripZodSchema = z.object({
  body: z
    .object({
      bookingIds: z.array(objectId).min(1).max(MAX_JOBS_PER_TRIP),
      stationId: objectId,
      latitude: z.coerce.number().min(-90).max(90).optional(),
      longitude: z.coerce.number().min(-180).max(180).optional(),
    })
    .strict(),
});

const arriveZodSchema = z.object({
  params: idParam,
  body: z.object(fix).strict(),
});

// CD-75: optional device times (ISO 8601) to tell a late upload from late evidence.
const isoTime = z
  .string()
  .max(40)
  .refine(v => !Number.isNaN(Date.parse(v)), 'Use an ISO 8601 time')
  .optional();

const evidenceZodSchema = z.object({
  params: idParam,
  body: z
    .object({ ...fix, capturedAt: isoTime, deviceTime: isoTime })
    .passthrough(),
});

// MA-6d0: extra photo on a flagged trip (GPS fix as for the first photo).
const extraEvidenceZodSchema = z.object({
  params: idParam,
  body: z
    .object({ ...fix, capturedAt: isoTime })
    .passthrough(),
});

// MA-6d0: appeal of a flag. Multipart: statement, optional bookingId, photos 0-3.
const appealZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      statement: z.string().trim().min(10).max(1000),
      bookingId: objectId.optional(),
    })
    .strict(),
});

const idParamZodSchema = z.object({ params: idParam });

const esgSummaryZodSchema = z.object({
  query: z
    .object({
      from: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
      to: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
      zoneId: objectId.optional(),
      stationId: objectId.optional(),
      groupBy: z.enum(['day', 'week', 'month']).optional(),
    })
    .passthrough(),
});

const listTripsZodSchema = z.object({
  query: z
    .object({
      status: z.enum(TRIP_STATUSES as [string, ...string[]]).optional(),
      riderId: objectId.optional(),
      stationId: objectId.optional(),
      severity: z.enum(FLAG_SEVERITY).optional(),
      overdue: z.enum(['true', 'false']).optional(),
      from: z.string().max(40).optional(),
      to: z.string().max(40).optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const verifyZodSchema = z.object({
  params: idParam,
  body: z.object({ note: z.string().trim().min(5).max(500) }).strict(),
});

const flagZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      severity: z.enum(FLAG_SEVERITY),
      reason: z.string().trim().min(5).max(1000),
      disputes: z
        .array(
          z.object({
            bookingId: objectId,
            amountPesewas: z.number().int().min(0).max(100_000_000),
          }),
        )
        .max(MAX_JOBS_PER_TRIP)
        .optional(),
    })
    .strict(),
});

export const disposalValidations = {
  startTripZodSchema,
  arriveZodSchema,
  evidenceZodSchema,
  extraEvidenceZodSchema,
  appealZodSchema,
  idParamZodSchema,
  listTripsZodSchema,
  esgSummaryZodSchema,
  verifyZodSchema,
  flagZodSchema,
};
