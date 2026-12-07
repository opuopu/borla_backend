import { CookieOptions, Response } from 'express';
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

export const setRefreshCookies = (res: Response, refreshToken: string) => {
  const options = { ...refreshCookieOptions(), maxAge: ONE_YEAR_MS };
  res.cookie('refreshToken', refreshToken, options);
  res.cookie('token', refreshToken, options);
};

// Same flags as when set, or a browser may keep the cookie.
export const clearRefreshCookies = (res: Response) => {
  const options = refreshCookieOptions();
  res.clearCookie('refreshToken', options);
  res.clearCookie('token', options);
};
