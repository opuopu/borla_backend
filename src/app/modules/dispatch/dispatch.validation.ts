import { z } from 'zod';
import { RIDER_AVAILABILITY, VEHICLE_TYPES } from './dispatch.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const setAvailabilityZodSchema = z.object({
  body: z.object({ state: z.enum(RIDER_AVAILABILITY) }).strict(),
});

const idParamZodSchema = z.object({
  params: z.object({ id: objectId }),
});

const listJobsZodSchema = z.object({
  query: z
    .object({
      status: z.string().max(40).optional(),
      search: z.string().max(100).optional(),
      zoneId: objectId.optional(),
      riderSearchStatus: z.string().max(40).optional(),
      state: z
        .enum(['cancelled', 'disputed', 'failed', 'expired', 'reassigned'])
        .optional(),
      from: z.string().max(40).optional(),
      to: z.string().max(40).optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const releaseRiderZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ reason: z.string().trim().min(5).max(500) }).strict(),
});

const manualOfferZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({ riderId: objectId, reason: z.string().trim().min(5).max(500) })
    .strict(),
});

const proposeEtaZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ minutes: z.number().int().min(1).max(240) }).strict(),
});

const decideEtaZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ accept: z.boolean() }).strict(),
});

const extendEtaZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      minutes: z.number().int().min(1).max(240),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
});

const resumeZodSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      note: z.string().trim().min(5).max(500),
      extendValidity: z.boolean().optional(),
    })
    .strict(),
});

const vehicleTypeZodSchema = z.object({
  params: z.object({ id: objectId }),
  // P1-DSP-8: type and the three ratings (positive ints, null clears one).
  body: z
    .object({
      vehicleType: z.enum(VEHICLE_TYPES).nullable().optional(),
      vehicleRatedPayloadKg: z.number().int().min(1).max(5000).nullable().optional(),
      vehicleCargoVolumeL: z.number().int().min(1).max(50000).nullable().optional(),
      vehicleMaxBags: z.number().int().min(1).max(100).nullable().optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Send at least one field'),
});

const vehicleFullZodSchema = z.object({
  body: z.object({ full: z.boolean() }).strict(),
});

export const dispatchValidations = {
  proposeEtaZodSchema,
  decideEtaZodSchema,
  extendEtaZodSchema,
  resumeZodSchema,
  vehicleTypeZodSchema,
  vehicleFullZodSchema,
  releaseRiderZodSchema,
  manualOfferZodSchema,
  listJobsZodSchema,
  setAvailabilityZodSchema,
  idParamZodSchema,
};
