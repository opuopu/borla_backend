// P0-SEC-4 (K14, K29): HTTP hardening shared by the REST app and Socket.IO.
import helmet from 'helmet';
import rateLimit, {
  MemoryStore,
  RateLimitExceededEventHandler,
} from 'express-rate-limit';
import type { Request } from 'express';
import httpStatus from 'http-status';
import AppError from '../error/AppError';
import { CorsOptions } from 'cors';
import config from '../config';
import { getRequestId } from '../utils/requestContext';

const toInt = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

// Allowed browser origins: CORS_ORIGINS (comma separated), else CLIENT_URL
// unless it is '*'. Native mobile apps and server-to-server callers (Hubtel)
// send no Origin header and are not affected by CORS.
export const allowedOrigins = (): string[] => {
  const raw =
    config.cors_origins ||
    (config.client_Url && config.client_Url !== '*' ? config.client_Url : '');
  return raw
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(origin => origin && origin !== '*');
};

let warned = false;

// With no allow-list: development reflects any origin (local dashboard on
// any port); production allows no cross-origin browser calls.
export const corsOrigin = (): CorsOptions['origin'] => {
  const origins = allowedOrigins();
  if (origins.length) return origins;
  if (config.NODE_ENV === 'production') {
    if (!warned) {
      console.warn(
        'CORS_ORIGINS is not set: cross-origin browser requests are blocked',
      );
      warned = true;
    }
    return false;
  }
  return true;
};

export const corsOptions = (): CorsOptions => ({
  origin: corsOrigin(),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // MA-9b: the dashboard may read the request id of a failed call.
  exposedHeaders: ['X-Request-Id', 'X-Correlation-Id'],
});

export const helmetMiddleware = helmet({
  // EJS payment pages and the Hubtel checkout redirect are not yet audited for
  // a CSP; enable one with the payment page rework.
  contentSecurityPolicy: false,
  // The dashboard (another origin) shows images served from /public.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
});

export const jsonBodyLimit = config.json_body_limit || '1mb';

// In-memory store: limits are per pod until the Redis store arrives with
// P0-RT-4. Counts per client IP (see TRUST_PROXY in app.ts).
export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: toInt(config.rate_limit_per_minute, 300),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: () => ({
    success: false,
    message: 'Too many requests, slow down',
    requestId: getRequestId(),
  }),
});

// Login, signup, OTP and password-reset endpoints: brute-force protection.
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: toInt(config.auth_rate_limit_per_15_min, 10),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: () => ({
    success: false,
    message: 'Too many attempts, please try again in 15 minutes',
    requestId: getRequestId(),
  }),
});

export const AUTH_LIMITED_PATHS = [
  '/api/v1/auth/login',
  '/api/v1/auth/signup',
  '/api/v1/auth/google',
  '/api/v1/auth/apple',
  '/api/v1/auth/change-temporary-password',
  '/api/v1/auth/forgot-password',
  '/api/v1/auth/reset-password',
  '/api/v1/otp/verify-otp',
  '/api/v1/otp/resend-otp',
];

// K32 / CD-98: password-reset requests (PATCH /auth/forgot-password).
// Operational values (not business rules): change here if support needs it.
// In-memory like the limiters above, so per pod until the Redis store lands.
export const RESET_REQUESTS_PER_EMAIL_PER_HOUR = 5;
export const RESET_REQUESTS_PER_IP_PER_HOUR = 20;
export const TOO_MANY_RESET_REQUESTS = 'TOO_MANY_RESET_REQUESTS';

// Exposed so tests can clear the counters.
export const resetRequestStores = {
  ip: new MemoryStore(),
  email: new MemoryStore(),
};

const rejectResetRequest: RateLimitExceededEventHandler = (
  _req,
  _res,
  next,
) =>
  next(
    new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      'Too many reset requests. Please try again later',
      '',
      TOO_MANY_RESET_REQUESTS,
    ),
  );

/** Per client IP; runs before body validation. */
export const resetRequestIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: RESET_REQUESTS_PER_IP_PER_HOUR,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: resetRequestStores.ip,
  handler: rejectResetRequest,
});

/** STORE-2: the public account deletion request form, per client IP. */
export const DELETION_REQUESTS_PER_IP_PER_HOUR = 5;
export const deletionRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: DELETION_REQUESTS_PER_IP_PER_HOUR,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: 'Too many requests. Please try again in an hour.',
});

/** Per email; runs after validation, which lower-cases `body.email`. */
export const resetRequestEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: RESET_REQUESTS_PER_EMAIL_PER_HOUR,
  standardHeaders: false,
  legacyHeaders: false,
  store: resetRequestStores.email,
  keyGenerator: (req: Request) =>
    `reset-email:${String(req.body?.email ?? '').toLowerCase()}`,
  handler: rejectResetRequest,
});
