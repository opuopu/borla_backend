// E2E-41: no credential material in any API response.
//
// `SAFE_USER_OMIT` is the Prisma `omit` for a user row that will be returned.
// `stripUserSecrets` is the net behind it: `sendResponse` runs every response
// body through it, so a user row read without the omit still leaves clean.

/** Prisma `omit` for any user row that goes into a response. */
export const SAFE_USER_OMIT = { password: true, refreshFamilies: true } as const;

/** Prisma `omit` for a verification row that goes into a response. */
export const SAFE_VERIFICATION_OMIT = { otp: true } as const;

// Field names that never leave the server: the password hash, the live
// refresh-token families and the encrypted 2FA secrets.
const SECRET_KEYS = new Set([
  'password',
  'refreshFamilies',
  'secretEnc',
  'pendingSecretEnc',
]);

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const hasSecret = (value: unknown, depth: number): boolean => {
  if (depth > 20) return false;
  if (Array.isArray(value)) return value.some(v => hasSecret(v, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const [key, v] of Object.entries(value)) {
    if (SECRET_KEYS.has(key)) return true;
    // The live OTP sits on the user's `verification` row.
    if (key === 'verification' && isPlainObject(v) && 'otp' in v) return true;
    if (hasSecret(v, depth + 1)) return true;
  }
  return false;
};

const strip = (value: unknown, depth: number): unknown => {
  if (depth > 20) return value;
  if (Array.isArray(value)) return value.map(v => strip(v, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (SECRET_KEYS.has(key)) continue;
    if (key === 'verification' && isPlainObject(v) && 'otp' in v) {
      const { otp: _otp, ...rest } = v;
      out[key] = strip(rest, depth + 1);
      continue;
    }
    out[key] = strip(v, depth + 1);
  }
  return out;
};

/**
 * A copy of `value` without the password hash, refresh-token families, 2FA
 * secrets and the OTP of a `verification` row, at any depth. Returns the same
 * object when there is nothing to remove.
 */
export const stripUserSecrets = <T>(value: T): T =>
  hasSecret(value, 0) ? (strip(value, 0) as T) : value;
