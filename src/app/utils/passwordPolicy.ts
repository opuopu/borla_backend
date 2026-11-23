// K33 / CD-99: the one rule for a password being set or changed (sign-up,
// reset, change). Login never checks it, so older passwords keep working.
import { z, ZodError } from 'zod';

export const WEAK_PASSWORD_CODE = 'WEAK_PASSWORD';
export const WEAK_PASSWORD_MESSAGE =
  'Use at least 8 characters with a letter and a number.';
export const PASSWORD_MIN_LENGTH = 8;

export const isStrongPassword = (value: string): boolean =>
  value.length >= PASSWORD_MIN_LENGTH &&
  /\p{L}/u.test(value) &&
  /\p{N}/u.test(value);

/** Zod schema for a new password; `requiredMessage` covers an empty value. */
export const newPasswordSchema = (requiredMessage = 'Password is required') =>
  z
    .string({ error: requiredMessage })
    .superRefine((value, ctx) => {
      if (!value) {
        ctx.addIssue({ code: 'custom', message: requiredMessage });
        return;
      }
      if (!isStrongPassword(value)) {
        ctx.addIssue({
          code: 'custom',
          message: WEAK_PASSWORD_MESSAGE,
          params: { code: WEAK_PASSWORD_CODE },
        });
      }
    });

/** True when a validation error was raised by the password rule. */
export const isWeakPasswordError = (err: ZodError): boolean =>
  err.issues.some(
    issue =>
      issue.code === 'custom' &&
      (issue as { params?: { code?: string } }).params?.code ===
        WEAK_PASSWORD_CODE,
  );
