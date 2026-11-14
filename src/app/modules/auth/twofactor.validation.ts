import { z } from 'zod';

// P2-SEC-1 (CD-65)

const code = z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits');
const recoveryCode = z.string().trim().min(10).max(14);

const enableZodSchema = z.object({
  body: z.object({ code }).strict(),
});

const disableZodSchema = z.object({
  body: z
    .object({ code: code.optional(), recoveryCode: recoveryCode.optional() })
    .strict()
    .refine(b => !!b.code !== !!b.recoveryCode, {
      message: 'Send either code or recoveryCode',
    }),
});

const verifyZodSchema = z.object({
  body: z
    .object({
      challengeToken: z.string().min(20).max(2000),
      code: code.optional(),
      recoveryCode: recoveryCode.optional(),
    })
    .strict()
    .refine(b => !!b.code !== !!b.recoveryCode, {
      message: 'Send either code or recoveryCode',
    }),
});

export const twoFactorValidations = {
  enableZodSchema,
  disableZodSchema,
  verifyZodSchema,
};
