import bcrypt from 'bcrypt';
import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken';
import { createHmac } from 'crypto';
import config from '../../config';

export const isPasswordMatched = async (
  plainTextPassword: string,
  hashedPassword: string | null,
) => {
  if (!hashedPassword) return false;
  return await bcrypt.compare(plainTextPassword, hashedPassword);
};

export const createToken = (
  jwtPayload: string | object | Buffer,
  secret: string,
  expiresIn: string | number,
): string => {
  return jwt.sign(jwtPayload, secret, { expiresIn } as SignOptions);
};

export const verifyToken = (token: string, secret: string) => {
  return jwt.verify(token, secret) as JwtPayload;
};

// `purpose` claim of the token that only /auth/reset-password accepts (MA-0u).
// auth() refuses any token that carries a purpose.
export const PASSWORD_RESET_PURPOSE = 'password_reset';

/**
 * MA-3u: the session version carried as `sv` in session tokens. It is derived
 * from the stored password hash (keyed HMAC, so the claim reveals nothing about
 * the hash): changing or resetting the password changes it, which ends every
 * refresh token issued before (no schema field needed). Accounts without a
 * password (Google/Apple) share the empty-password value.
 */
export const sessionVersionOf = (passwordHash: string | null | undefined) =>
  createHmac('sha256', String(config.jwt_refresh_secret ?? ''))
    .update(`session-version:${passwordHash ?? ''}`)
    .digest('base64url')
    .slice(0, 16);

/** Code returned when a refresh token belongs to an ended session (MA-3u). */
export const SESSION_REVOKED = 'SESSION_REVOKED';
