import * as Sentry from '@sentry/node';
import config from '@app/config';

/**
 * MA-4c crash reporting (provisional tool: Sentry, decision D8). Initialised only when
 * SENTRY_DSN is set. Only 5xx and unhandled errors are reported; request headers, cookies,
 * bodies and token-like query values are removed before anything leaves the server.
 */
const REDACTED = '[redacted]';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'token',
  'devicetoken',
  'otp',
  'code',
  'pin',
  'password',
  'newpassword',
  'oldpassword',
  'currentpassword',
  'secret',
  'phone',
  'phonenumber',
  'email',
  'latitude',
  'longitude',
  'coordinates',
  'data',
  'body',
]);

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SECRET_PARAM =
  /([?&](?:token|access_token|refresh_token|otp|code|password)=)[^&#\s]*/gi;
const MAX_DEPTH = 8;

export const scrubString = (value: string): string =>
  value
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(SECRET_PARAM, `$1${REDACTED}`)
    .replace(EMAIL, REDACTED);

export const scrubValue = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map(v => scrubValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))
      ? REDACTED
      : scrubValue(item, depth + 1);
  }
  return out;
};

type EventLike = {
  user?: { id?: string | number };
  request?: { url?: string; method?: string };
  exception?: { values?: { value?: string; type?: string }[] };
  [key: string]: unknown;
};

/** Pure `beforeSend`: user id only, request url+method only (no headers, cookies, body, query). */
export const scrubEvent = <T extends object>(input: T): T => {
  const event = input as EventLike;
  const next = scrubValue({
    ...event,
    user: undefined,
    request: undefined,
  }) as EventLike;
  if (event.user?.id !== undefined) next.user = { id: String(event.user.id) };
  if (event.request) {
    // The query string may carry tokens: keep the path only.
    const url = event.request.url?.split('?')[0];
    next.request = {
      ...(url ? { url: scrubString(url) } : {}),
      ...(event.request.method ? { method: event.request.method } : {}),
    };
  }
  // Prisma messages repeat the failed call's arguments (emails, phones, hashes).
  for (const ex of next.exception?.values ?? []) {
    if (ex.type?.startsWith('PrismaClient')) ex.value = REDACTED;
  }
  return next as T;
};

export const scrubBreadcrumb = <T extends object>(input: T): T | null => {
  const crumb = input as { category?: string; data?: Record<string, unknown> };
  if (crumb.category === 'console') return null;
  const next = scrubValue(crumb) as typeof crumb;
  if (crumb.data && /^(http|fetch|xhr)/.test(crumb.category ?? '')) {
    const { url, method, status_code } = crumb.data;
    next.data = {
      ...(typeof url === 'string'
        ? { url: scrubString(url.split('?')[0]) }
        : {}),
      ...(method !== undefined ? { method } : {}),
      ...(status_code !== undefined ? { status_code } : {}),
    };
  }
  return next as T;
};

let enabled = false;

export const initCrashReporting = (): void => {
  if (!config.sentry_dsn || enabled) return;
  Sentry.init({
    dsn: config.sentry_dsn,
    release: process.env.npm_package_version,
    environment: config.NODE_ENV || 'development',
    tracesSampleRate: 0,
    // @sentry/node v11 replaces `sendDefaultPii` by `dataCollection`: nothing personal is collected.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    // The process-level handlers in server.ts report fatals and then shut down gracefully.
    integrations: defaults =>
      defaults.filter(
        i =>
          !['OnUncaughtException', 'OnUnhandledRejection', 'Console'].includes(
            i.name,
          ),
      ),
    beforeSend: event => scrubEvent(event),
    beforeBreadcrumb: crumb => scrubBreadcrumb(crumb),
  });
  enabled = true;
};

/** Report an unexpected error (5xx / unhandled). No-op when reporting is off. */
export const captureServerError = (error: unknown, requestId?: string): void => {
  if (!enabled) return;
  // MA-9b: tag with the request id the client sees as "Error ref".
  if (requestId) Sentry.captureException(error, { tags: { requestId } });
  else Sentry.captureException(error);
};

/** Fatal path: report, then give the transport a moment to deliver before the process exits. */
export const reportFatal = async (error: unknown): Promise<void> => {
  if (!enabled) return;
  Sentry.captureException(error);
  await Sentry.flush(2000).catch(() => false);
};
