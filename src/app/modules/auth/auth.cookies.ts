import { CookieOptions, Request, Response } from 'express';
import config from '../../config';

const ONE_YEAR_MS = 31536000000;

// Refresh cookie flags, one place for every endpoint that sets or clears it.
// Always httpOnly (no script can read it). Production: the dashboard and the
// API are on different sites, so the cookie must be SameSite=None, which
// browsers accept only with Secure (https). Development (http://localhost):
// no Secure (it would be dropped on http) and SameSite=Lax; localhost ports
// are the same site, so the dashboard still sends it.
// The browser only stores and sends it when the request itself is made with
// credentials (fetch `credentials: 'include'`) and CORS allows credentials.
export const refreshCookieOptions = (
  nodeEnv: string | undefined = config.NODE_ENV,
): CookieOptions => {
  const production = nodeEnv === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'lax',
    path: '/',
  };
};

// The cookie has a name of its own. The generic names used before
// (`refreshToken`, `token`) are shared with any other app on the same host:
// browsers ignore the port, so on localhost another project's `refreshToken`
// cookie was sent too, came first in the header and was the one read (401 on
// every reload). In production the `__Host-` prefix makes the browser refuse
// the cookie unless it is Secure, Path=/ and host-only, so no other subdomain
// can plant or shadow it.
const BASE_NAME = 'borla_refreshToken';
export const refreshCookieName = (
  nodeEnv: string | undefined = config.NODE_ENV,
) => (nodeEnv === 'production' ? `__Host-${BASE_NAME}` : BASE_NAME);

// Names set by earlier versions; still read as a fallback and cleared.
const LEGACY_NAMES = ['refreshToken', 'token'] as const;

export const setRefreshCookies = (res: Response, refreshToken: string) => {
  res.cookie(refreshCookieName(), refreshToken, {
    ...refreshCookieOptions(),
    maxAge: ONE_YEAR_MS,
  });
};

// The app's own cookie wins; the old generic name is used only without it.
export const readRefreshCookie = (req: Request): string | undefined =>
  req.cookies?.[refreshCookieName()] || req.cookies?.refreshToken || undefined;

// Same flags as when set, or a browser may keep the cookie.
export const clearRefreshCookies = (res: Response) => {
  const options = refreshCookieOptions();
  for (const name of [refreshCookieName(), ...LEGACY_NAMES]) {
    res.clearCookie(name, options);
  }
};
