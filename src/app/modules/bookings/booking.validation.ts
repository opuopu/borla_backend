import { z } from 'zod';
import { gateNoteField } from '../../utils/gateNote';

export const historyPageQuerySchema = z
  .object({
    filter: z.enum(['today', 'weekly', 'monthly', 'all']).default('weekly'),
    page: z.coerce
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(1),
    limit: z.coerce.number().int().positive().max(100).default(10),
  })
  .refine(
    query => Number.isSafeInteger((query.page - 1) * query.limit),
    'Pagination offset is too large',
  );

export const acceptedBookingsQuerySchema = z
  .object({
    page: z.coerce
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(1),
    limit: z.coerce.number().int().positive().max(100).default(10),
  })
  .refine(
    query => Number.isSafeInteger((query.page - 1) * query.limit),
    'Pagination offset is too large',
  );

// P1-PRC-1: price by standard bags. `weight` alone (legacy app) prices one
// bag and only sets the "revised quote expected" flag.
const bagCountField = z.coerce
  .number()
  .int('Number of bags must be a whole number')
  .positive('Number of bags must be at least 1')
  .max(1000);

const estimatePriceZodSchema = z.object({
  body: z.object({
    bagCount: bagCountField.optional(),
    binQuantity: bagCountField.optional(),
    weight: z.coerce.number().finite().positive('Weight must be greater than 0').optional(),
    // E2E-3: optional pickup point; the answer then carries `coverage`.
    pickupLatitude: z.coerce.number().min(-90).max(90).optional(),
    pickupLongitude: z.coerce.number().min(-180).max(180).optional(),
  }),
});

// MA-8f: GET /:id/revised-quote/preview?bagCount=
const revisedQuotePreviewZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
  query: z.object({ bagCount: bagCountField }),
});

const revisedQuoteZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
  body: z.object({
    bagCount: bagCountField,
    reason: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500),
  }),
});

// MA-6b0 (CD-32): rider hazardous-waste report. Photos (1-5) come from the upload.
export const HAZARD_TYPES = ['medical', 'chemical', 'batteries', 'flammable', 'other'] as const;
const hazardousReportZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
  body: z
    .object({
      type: z.enum(HAZARD_TYPES),
      note: z.string().trim().max(500, 'The note can be at most 500 characters').optional(),
    })
    .refine(b => b.type !== 'other' || !!b.note, {
      message: 'Describe the hazard when the type is "other"',
      path: ['note'],
    }),
});

// MA-6a0 (CD-37): the customer switches a cash job to MoMo.
const paymentMethodSwitchZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
  body: z.object({ method: z.literal('hubtel') }),
});

// MA-9a (CD-100): the assigned rider reports the customer cannot pay cash.
const cashUnavailableZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
  body: z.object({ note: z.string().trim().max(300).optional() }).optional(),
});

const bookingIdParamZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id') }),
});

const decideQuoteZodSchema = z.object({
  params: z.object({
    id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid booking id'),
    quoteId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid quote id'),
  }),
});

// Stored form ("public/uploads/waste-images/x.png") or request form
// ("/uploads/waste-images/x.png"); one safe file name, no "..", no scheme.
// Limited to the waste-images folder so a customer cannot attach another
// folder's file (e.g. a KYC card, whose links the API signs) to a booking.
const wasteImagePath = z
  .string()
  .max(300)
  .regex(
    /^\/?(?:public\/)?uploads\/waste-images\/[A-Za-z0-9._-]+$/,
    'Invalid waste image path',
  )
  .refine(v => !v.includes('..'), 'Invalid waste image path');

const createBookingZodSchema = z.object({
  body: z.object({
    wasteCategory: z.enum(['organic', 'metal', 'plastic', 'general', 'paper']),
    // SEC-FIX-3: only this server's own waste-image upload paths.
    wasteImages: z.array(wasteImagePath).max(5).optional().default([]),
    // MA-1b: the bag app sends only `bagCount`; the legacy bin/kg fields are
    // optional and the server fills them (binQuantity = bags, wasteSize =
    // bags x pricing.standardBagMaxWeightKg). One of bagCount/binQuantity is
    // required (checked below).
    binSize: z.string().nonempty('Bin size is required').optional(),
    binQuantity: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseInt(val) : val;
        if (isNaN(num)) throw new Error('Invalid bin quantity');
        return num;
      })
      .refine(val => val > 0, 'Bin quantity must be greater than 0')
      .optional(),
    bagCount: bagCountField.optional(),
    wasteSize: z.coerce.number().finite().positive().optional(),
    pickupLatitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) throw new Error('Invalid pickup latitude');
        return num;
      })
      .refine(
        val => val >= -90 && val <= 90,
        'Pickup latitude must be between -90 and 90',
      ),
    pickupLongitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) throw new Error('Invalid pickup longitude');
        return num;
      })
      .refine(
        val => val >= -180 && val <= 180,
        'Pickup longitude must be between -180 and 180',
      ),
    pickupAddress: z.string().nonempty('Pickup address is required'),
    // MA-8b2 (CD-105): private directions for the assigned rider.
    gateNote: gateNoteField,
    dropoffLatitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) throw new Error('Invalid dropoff latitude');
        return num;
      })
      .refine(
        val => val >= -90 && val <= 90,
        'Dropoff latitude must be between -90 and 90',
      )
      .optional(),
    dropoffLongitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) throw new Error('Invalid dropoff longitude');
        return num;
      })
      .refine(
        val => val >= -180 && val <= 180,
        'Dropoff longitude must be between -180 and 180',
      )
      .optional(),
    dropoffAddress: z.string().optional(),
    vehicleType: z.string().optional(),
    estimatedDistance: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) throw new Error('Invalid estimated distance');
        return num;
      })
      .optional(),
    estimatedTime: z.string().optional(),
    paymentMethod: z.enum(['hubtel', 'cash']),
    neighbours: z
      .preprocess(
        value => {
          if (typeof value !== 'string') return value;
          try {
            return JSON.parse(value);
          } catch {
            return value;
          }
        },
        z
          .array(
            z.object({
              name: z
                .string()
                .trim()
                .min(1, 'Neighbour name is required')
                .max(100, 'Neighbour name must not exceed 100 characters'),
              amount: z
                .union([z.number(), z.string()])
                .transform(value =>
                  typeof value === 'string' ? Number(value) : value,
                )
                .refine(
                  value => Number.isFinite(value) && value > 0,
                  'Neighbour amount must be greater than 0',
                ),
            }),
          )
          .max(100, 'A booking can contain at most 100 neighbours'),
      )
      .optional()
      .default([]),
    // Scheduling fields
    isScheduled: z
      .union([z.boolean(), z.string()])
      .transform(val => {
        if (typeof val === 'string') {
          return val === 'true' || val === '1';
        }
        return val;
      })
      .optional()
      .default(false),
    scheduledFor: z
      .string()
      .optional()
      .refine(
        val => {
          if (!val) return true;
          const date = new Date(val);
          return !isNaN(date.getTime());
        },
        { message: 'Invalid scheduled date format' },
      ),
    scheduledDate: z
      .string()
      .optional()
      .refine(
        val => {
          if (!val) return true;
          // Can be "today", "tomorrow", or any date string
          return true;
        },
        { message: 'Invalid scheduled date value' },
      ),
    // price: z
    //   .union([z.number(), z.string()])
    //   .transform(val => {
    //     const num = typeof val === 'string' ? parseFloat(val) : val;
    //     if (isNaN(num)) throw new Error('Invalid price');
    //     return num;
    //   })
    //   .refine(val => val >= 0, 'Price must be non-negative'),
  }).refine(body => body.bagCount != null || body.binQuantity != null, {
    message: 'Number of bags is required',
    path: ['bagCount'],
  }),
});

const updateBookingStatusZodSchema = z.object({
  body: z.object({
    status: z.enum(['accepted', 'in_progress', 'completed', 'cancelled']),
  }),
});

const headingToStationZodSchema = z.object({
  body: z.object({
    stationId: z.string().nonempty('Station ID is required'),
  }),
});

const getBookingsQueryZodSchema = z.object({
  query: z.preprocess(
    val => {
      // Ensure we always have an object with default values
      const query = typeof val === 'object' && val !== null ? val : {};
      return {
        status: (query as any).status || 'pending',
        page: (query as any).page || '1',
        limit: (query as any).limit || '10',
        latitude: (query as any).latitude || undefined,
        longitude: (query as any).longitude || undefined,
        radius: (query as any).radius || '10',
        populateUser: (query as any).populateUser || 'false',
      };
    },
    z.object({
      status: z
        .string()
        .transform(val => {
          if (!val || val.trim() === '') return 'pending';
          return val.trim();
        })
        .refine(
          val =>
            [
              'pending',
              'accepted',
              'open',
              'ongoing',
              'scheduled',
              'history',
              'arrived_pickup',
              'garbage_ready',
              'garbage_collected',
              'payment_collected',
              'heading_to_station',
              'completed',
              'cancelled',
            ].includes(val),
          {
            message:
              'Status must be one of: pending, accepted, open, ongoing, scheduled, history, arrived_pickup, garbage_ready, garbage_collected, payment_collected, heading_to_station, completed, cancelled',
          },
        ),
      page: z.string().transform(val => {
        if (!val || val.trim() === '') return 1;
        const parsed = parseInt(val, 10);
        return isNaN(parsed) || parsed < 1 ? 1 : parsed;
      }),
      limit: z.string().transform(val => {
        if (!val || val.trim() === '') return 10;
        const parsed = parseInt(val, 10);
        return isNaN(parsed) || parsed < 1 ? 10 : Math.min(parsed, 100);
      }),
      latitude: z
        .string()
        .optional()
        .transform(val => {
          if (!val || val.trim() === '') return undefined;
          const parsed = parseFloat(val);
          return isNaN(parsed) ? undefined : parsed;
        }),
      longitude: z
        .string()
        .optional()
        .transform(val => {
          if (!val || val.trim() === '') return undefined;
          const parsed = parseFloat(val);
          return isNaN(parsed) ? undefined : parsed;
        }),
      radius: z.string().transform(val => {
        if (!val || val.trim() === '') return 10;
        const parsed = parseFloat(val);
        return isNaN(parsed) || parsed < 1 ? 10 : parsed;
      }),
      populateUser: z
        .string()
        .optional()
        .transform(val => {
          if (!val || val.trim() === '') return false;
          return ['true', '1', 'yes'].includes(val.trim().toLowerCase());
        }),
    }),
  ),
});

const processPaymentZodSchema = z.object({
  body: z.object({
    paymentMethod: z
      .enum(['hubtel', 'cash'])
      .refine(val => val === 'hubtel' || val === 'cash', {
        message: 'Payment method must be either hubtel or cash',
      }),
  }),
});

export const bookingValidations = {
  revisedQuoteZodSchema,
  revisedQuotePreviewZodSchema,
  hazardousReportZodSchema,
  paymentMethodSwitchZodSchema,
  cashUnavailableZodSchema,
  decideQuoteZodSchema,
  bookingIdParamZodSchema,
  estimatePriceZodSchema,
  handoverZodSchema: z.object({
    params: z.object({
      id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid booking ID'),
    }),
  }),
  createBookingZodSchema,
  updateBookingStatusZodSchema,
  getBookingsQueryZodSchema,
  processPaymentZodSchema,
  headingToStationZodSchema,
};
