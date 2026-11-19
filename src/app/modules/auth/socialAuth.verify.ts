// MA-3d: server-side verification of Google and Apple identity tokens.
// The app sends the provider's signed token; identity (email, subject) is read
// only from a token whose signature, issuer, audience and expiry check out.
import crypto from 'crypto';
import httpStatus from 'http-status';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import axios from 'axios';
import AppError from 'app/error/AppError';
import config from 'app/config';

export const SOCIAL_AUTH_CODES = {
  notConfigured: 'SOCIAL_AUTH_NOT_CONFIGURED',
  invalidToken: 'SOCIAL_TOKEN_INVALID',
  emailUnverified: 'SOCIAL_EMAIL_UNVERIFIED',
  riderSignupRequired: 'RIDER_SIGNUP_REQUIRED',
} as const;

export type VerifiedSocialIdentity = {
  provider: 'google' | 'apple';
  subject: string;
  email: string;
  name?: string;
  picture?: string;
};

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URI = 'https://appleid.apple.com/auth/keys';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

const list = (...values: (string | undefined)[]) =>
  values
    .flatMap(v => (v ? v.split(',') : []))
    .map(v => v.trim())
    .filter(Boolean);

// Read at call time so a config change (or a test) needs no restart.
export const googleAudiences = () =>
  list(
    config.google_web_client_id,
    config.google_android_client_id,
    config.google_ios_client_id,
  );
export const appleAudiences = () =>
  list(config.apple_bundle_id, config.apple_service_id);

const invalid = (message = 'Invalid sign-in token') =>
  new AppError(
    httpStatus.UNAUTHORIZED,
    message,
    '',
    SOCIAL_AUTH_CODES.invalidToken,
  );

const notConfigured = (provider: string) =>
  new AppError(
    httpStatus.SERVICE_UNAVAILABLE,
    `${provider} sign-in is not configured`,
    '',
    SOCIAL_AUTH_CODES.notConfigured,
  );

const verifiedEmail = (email: unknown, emailVerified: unknown) => {
  if (typeof email !== 'string' || !email.includes('@')) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The provider did not share an email address',
      '',
      SOCIAL_AUTH_CODES.emailUnverified,
    );
  }
  // Apple sends the flag as a string, Google as a boolean.
  if (emailVerified !== true && emailVerified !== 'true') {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'The email address is not verified with the provider',
      '',
      SOCIAL_AUTH_CODES.emailUnverified,
    );
  }
  return email.trim().toLowerCase();
};

const googleClient = new OAuth2Client();

export const verifyGoogleIdToken = async (
  idToken: string,
): Promise<VerifiedSocialIdentity> => {
  const audience = googleAudiences();
  if (!audience.length) throw notConfigured('Google');
  let payload;
  try {
    // Checks signature (Google certs), issuer, audience and expiry.
    const ticket = await googleClient.verifyIdToken({ idToken, audience });
    payload = ticket.getPayload();
  } catch {
    throw invalid();
  }
  if (!payload || !payload.sub || !GOOGLE_ISSUERS.includes(payload.iss)) {
    throw invalid();
  }
  return {
    provider: 'google',
    subject: payload.sub,
    email: verifiedEmail(payload.email, payload.email_verified),
    name: payload.name,
    picture: payload.picture,
  };
};

// Apple's public keys (JWKS), cached for 6 hours and refetched (at most once a
// minute) when a token names an unknown key id.
const APPLE_KEYS_TTL_MS = 6 * 60 * 60 * 1000;
const APPLE_REFETCH_MIN_MS = 60 * 1000;
type AppleJwk = { kid?: string; kty?: string; [k: string]: unknown };
let appleKeyCache: { keys: AppleJwk[]; fetchedAt: number } | null = null;

const fetchAppleKeys = async () => {
  const res = await axios.get<{ keys?: AppleJwk[] }>(APPLE_JWKS_URI, {
    timeout: 5000,
  });
  const keys = Array.isArray(res.data?.keys) ? res.data.keys : [];
  appleKeyCache = { keys, fetchedAt: Date.now() };
  return keys;
};

export const appleSigningKey = async (kid: string) => {
  const age = appleKeyCache ? Date.now() - appleKeyCache.fetchedAt : Infinity;
  let keys =
    age < APPLE_KEYS_TTL_MS ? appleKeyCache!.keys : await fetchAppleKeys();
  let jwk = keys.find(k => k.kid === kid);
  if (!jwk && age >= APPLE_REFETCH_MIN_MS && age < APPLE_KEYS_TTL_MS) {
    keys = await fetchAppleKeys();
    jwk = keys.find(k => k.kid === kid);
  }
  if (!jwk || jwk.kty !== 'RSA') throw new Error('unknown Apple key');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
};

// Apple carries SHA-256(raw nonce) in the token; the app sends the raw nonce.
export const hashNonce = (rawNonce: string) =>
  crypto.createHash('sha256').update(rawNonce, 'utf8').digest('hex');

const safeEqual = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

export const verifyAppleIdentityToken = async (
  identityToken: string,
  rawNonce: string,
): Promise<VerifiedSocialIdentity> => {
  const audience = appleAudiences();
  if (!audience.length) throw notConfigured('Apple');

  const header = jwt.decode(identityToken, { complete: true })?.header;
  if (!header?.kid || header.alg !== 'RS256') throw invalid();

  let payload: jwt.JwtPayload;
  try {
    const key = await appleSigningKey(header.kid);
    const verified = jwt.verify(identityToken, key, {
      algorithms: ['RS256'],
      issuer: APPLE_ISSUER,
      audience: audience as [string, ...string[]],
    });
    if (typeof verified === 'string') throw new Error('unexpected payload');
    payload = verified;
  } catch {
    throw invalid();
  }
  if (!payload.sub || typeof payload.exp !== 'number') throw invalid();
  if (
    typeof payload.nonce !== 'string' ||
    !safeEqual(payload.nonce, hashNonce(rawNonce))
  ) {
    throw invalid('Invalid sign-in nonce');
  }
  return {
    provider: 'apple',
    subject: payload.sub,
    email: verifiedEmail(payload.email, payload.email_verified),
  };
};
