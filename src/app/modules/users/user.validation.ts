import { z } from 'zod';
import { newPasswordSchema } from '../../utils/passwordPolicy';

const updateLocationZodSchema = z.object({
  body: z.object({
    latitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid latitude value');
        }
        return num;
      })
      .refine(val => val >= -90 && val <= 90, {
        message: 'Latitude must be between -90 and 90',
      }),
    longitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid longitude value');
        }
        return num;
      })
      .refine(val => val >= -180 && val <= 180, {
        message: 'Longitude must be between -180 and 180',
      }),
    locationName: z
      .string()
      .min(1, 'Location name cannot be empty')
      .max(200, 'Location name is too long')
      .optional(),
  }),
});

// POST /users (staff-only). Whitelist: unknown keys are stripped, so status,
// isDeleted, verification, riderVerified, rewardPoints, zoneId and friends can
// never be set from the body. Only non-staff roles may be created here; staff
// accounts come with the roles and permissions work (CD-42).
const createUserZodSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1).max(200),
    email: z.string().trim().email().optional(),
    phoneNumber: z.string().trim().min(1).max(30).optional(),
    // K33 / CD-99: staff-set passwords follow the same rule as sign-up.
    password: newPasswordSchema(),
    role: z.enum(['user', 'institute', 'rider']).optional(),
    dateOfBirth: z.coerce.date().optional(),
    locationName: z.string().max(200).optional(),
  }),
});

// Shared bounded fields.
const coordinate = (label: string, limit: number) =>
  z
    .union([z.number(), z.string().trim().min(1)])
    .transform(val => (typeof val === 'string' ? Number(val) : val))
    .refine(val => Number.isFinite(val) && val >= -limit && val <= limit, {
      message: `${label} must be a number between -${limit} and ${limit}`,
    });

const pastDate = z.coerce
  .date()
  .refine(d => !Number.isNaN(d.getTime()) && d.getTime() <= Date.now(), {
    message: 'Date must be a valid date in the past',
  });

// PATCH /users/update-my-profile (K4). Whitelist of what a user may change on
// their own account; every other key (role, status, accountType, isDeleted,
// riderVerified, rewardPoints, zoneId, referredById, wallet, verification,
// email, password, ...) is stripped. profilePicture and ghanaCardId are set
// by the controller from uploaded files, never from the body.
// phoneNumber and email are not here: they are login and OTP identifiers and
// need an OTP-verified change flow (security review, 2026-11-12).
// wasteCapacity is dropped by the controller for non-riders.
const updateMyProfileZodSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(1).max(200).optional(),
      dateOfBirth: pastDate.optional(),
      locationName: z.string().max(200).optional(),
      latitude: coordinate('Latitude', 90).optional(),
      longitude: coordinate('Longitude', 180).optional(),
      wasteCapacity: z
        .union([z.number(), z.string().trim().min(1)])
        .optional(),
    })
    .refine(b => (b.latitude === undefined) === (b.longitude === undefined), {
      message: 'Send latitude and longitude together',
    }),
});

// PATCH /users/:id (staff, SEC-FIX-2). Strict allow-list of profile fields:
// any other key (role, accountType, status, isDeleted, riderVerified,
// verification, password, email, referral and money fields, ...) is rejected
// with 400. Role changes go through the access module, rider approval through
// riderVerification, block/unblock through /:id/toggle-status and deletion
// through DELETE /:id. profilePicture and ghanaCardId are set by the controller
// from uploaded files, never from the body.
const updateUserByStaffZodSchema = z.object({
  body: z
    .object({
      name: z.string().trim().min(1).max(200).optional(),
      // phoneNumber is a sign-in/OTP identifier: staff cannot change it here (takeover risk).
      dateOfBirth: pastDate.optional(),
      locationName: z.string().max(200).optional(),
      latitude: coordinate('Latitude', 90).optional(),
      longitude: coordinate('Longitude', 180).optional(),
      wasteCapacity: z
        .union([z.number(), z.string().trim().min(1)])
        .optional(),
    })
    .strict()
    .refine(b => (b.latitude === undefined) === (b.longitude === undefined), {
      message: 'Send latitude and longitude together',
    }),
});

export const userValidation = {
  updateLocationZodSchema,
  createUserZodSchema,
  updateMyProfileZodSchema,
  updateUserByStaffZodSchema,
};
