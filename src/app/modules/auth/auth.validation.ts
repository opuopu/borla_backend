import { z } from 'zod';
import { newPasswordSchema } from '../../utils/passwordPolicy';
export const optionalEmail = z.preprocess(
  value =>
    typeof value === 'string' ? value.trim().toLowerCase() || undefined : value,
  z.string().email('Invalid email format').optional(),
);
export const optionalPhone = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || undefined : value),
  z.string().min(1).optional(),
);

const signupZodSchema = z
  .object({
    files: z.any().optional(),
    body: z
      .object({
        name: z
          .string()
          .nonempty('Name is required')
          .min(2, 'Name must be at least 2 characters'),
        email: optionalEmail,
        phoneNumber: optionalPhone,
        role: z.enum(['user', 'institute', 'rider']).optional(),
        referralCode: z
          .string()
          .trim()
          .min(6, 'Referral code must be at least 6 characters')
          .max(20, 'Referral code must not exceed 20 characters')
          .transform(code => code.toUpperCase())
          .optional(),
        location: z
          .object({
            type: z.literal('Point'),
            coordinates: z
              .array(z.union([z.number(), z.string()]))
              .length(2, 'Coordinates must be an array of two numbers')
              .transform(coords => {
                return coords.map(c => {
                  const num = typeof c === 'string' ? parseFloat(c) : c;
                  if (isNaN(num)) {
                    throw new Error('Coordinates must be valid numbers');
                  }
                  return num;
                });
              }),
          })
          .optional(),
        locationName: z.string().optional(),
        dateOfBirth: z.string().optional(),
        ghanaCardId: z.array(z.string()).optional(), // Array of image URLs
        tricycleLicense: z.array(z.string().min(1)).max(1).optional(),
        sanitationPermit: z.array(z.string().min(1)).max(1).optional(),
        wasteCapacity: z.coerce.number().finite().positive().optional(),
        // MA-0s: the rider agreed to the Safety & Sanitation Toolkit before the form.
        safetyToolkitAccepted: z.boolean().optional(),
        // K33 / CD-99: shared password rule.
        password: newPasswordSchema('Password is required'),
        confirmPassword: z.string().nonempty('Confirm password is required'),
      })
      .refine(data => !!(data.email || data.phoneNumber), {
        message: 'Either email or phone number is required',
        path: ['email'],
      })
      .superRefine((data, ctx) => {
        if (data.role !== 'rider') return;
        for (const field of ['tricycleLicense', 'sanitationPermit'] as const) {
          if (!data[field]?.length) {
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: `${field} file is required for riders`,
            });
          }
        }
        if (!data.wasteCapacity) {
          ctx.addIssue({
            code: 'custom',
            path: ['wasteCapacity'],
            message: 'Waste capacity in kg is required for riders',
          });
        }
      })
      .refine(data => data.password === data.confirmPassword, {
        message: "Passwords don't match",
        path: ['confirmPassword'],
      })
      .refine(
        data => {
          if (data.role === 'rider') {
            return !!data.dateOfBirth;
          }
          return true;
        },
        {
          message: 'Date of Birth is required for riders',
          path: ['dateOfBirth'],
        },
      )
      .refine(
        data => {
          if (data.role === 'rider') {
            return data.ghanaCardId && data.ghanaCardId.length > 0;
          }
          return true;
        },
        {
          message: 'At least one Ghana Card image is required for riders',
          path: ['ghanaCardId'],
        },
      ),
  })
  .superRefine((request, ctx) => {
    if (request.body.role !== 'rider') return;
    // Require real multipart uploads rather than trusting client-supplied URLs.
    const files = (request as { files?: Record<string, unknown[]> }).files;
    for (const field of ['tricycleLicense', 'sanitationPermit']) {
      if (!files?.[field]?.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['body', field],
          message: `${field} must be uploaded as a file`,
        });
      }
    }
  });

const loginZodSchema = z.object({
  body: z
    .object({
      email: optionalEmail,
      phoneNumber: optionalPhone,
      password: z.string().nonempty('Password is required'),
    })
    .refine(data => data.email || data.phoneNumber, {
      message: 'Either email or phone number is required',
      path: ['email'],
    }),
});

const changePasswordZodSchema = z.object({
  body: z
    .object({
      oldPassword: z.string().nonempty('Old password is required'),
      newPassword: newPasswordSchema('New password is required'),
      confirmPassword: z.string().nonempty('Confirm password is required'),
    })
    .refine(data => data.newPassword === data.confirmPassword, {
      message: "Passwords don't match",
      path: ['confirmPassword'],
    }),
});

const changeTemporaryPasswordZodSchema = z.object({
  body: z
    .object({
      changeToken: z.string().nonempty('Change token is required'),
      newPassword: newPasswordSchema('New password is required'),
      confirmPassword: z.string().nonempty('Confirm password is required'),
    })
    .refine(data => data.newPassword === data.confirmPassword, {
      message: "Passwords don't match",
      path: ['confirmPassword'],
    }),
});

const forgotPasswordZodSchema = z.object({
  body: z.object({
    // K32: normalised so the per-email reset limit cannot be dodged by case.
    email: z.preprocess(
      value =>
        typeof value === 'string' ? value.trim().toLowerCase() : value,
      z.string().nonempty('Email is required').email('Invalid email format'),
    ),
  }),
});

const resetPasswordZodSchema = z.object({
  body: z
    .object({
      newPassword: newPasswordSchema('New password is required'),
      confirmPassword: z.string().nonempty('Confirm password is required'),
    })
    .refine(data => data.newPassword === data.confirmPassword, {
      message: "Passwords don't match",
      path: ['confirmPassword'],
    }),
});

// MA-3d: provider tokens only; email and name come from the verified token.
const socialRole = z.enum(['user', 'rider']).optional();
const googleAuthZodSchema = z.object({
  body: z
    .object({
      idToken: z.string().min(1, 'idToken is required').max(4096),
      role: socialRole,
    })
    .strict(),
});

const appleAuthZodSchema = z.object({
  body: z
    .object({
      identityToken: z.string().min(1, 'identityToken is required').max(4096),
      nonce: z.string().min(16).max(128),
      role: socialRole,
      name: z.string().trim().max(100).optional(),
    })
    .strict(),
});

// MA-0r: the mobile app has no cookie jar, so the refresh token may also come
// in the JSON body. Both are optional here; the controller prefers the cookie.
const refreshTokenZodSchema = z.object({
  body: z.object({ refreshToken: z.string().optional() }).optional(),
});

export const authValidations = {
  refreshTokenZodSchema,
  signupZodSchema,
  loginZodSchema,
  changePasswordZodSchema,
  changeTemporaryPasswordZodSchema,
  forgotPasswordZodSchema,
  resetPasswordZodSchema,
  googleAuthZodSchema,
  appleAuthZodSchema,
};
