// MA-0r: the refresh token is accepted from the cookie (dashboard) or from the
// JSON body (mobile app). Same checks and same response either way.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() } },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { sessionVersionOf } from '@app/modules/auth/user.utils';

const USER_ID = '64b7f0c2a1b2c3d4e5f60741';
const OTHER_ID = '64b7f0c2a1b2c3d4e5f60742';
const findUnique = prisma.user.findUnique as unknown as jest.Mock;

const account = (over: Record<string, unknown> = {}) => ({
  id: USER_ID,
  email: 'user@example.com',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  verification: { status: true },
  ...over,
});

const refreshFor = (
  userId = USER_ID,
  options: jwt.SignOptions = {},
  secret = process.env.JWT_REFRESH_SECRET!,
) => jwt.sign({ userId, role: 'user', sv: sessionVersionOf(undefined) }, secret, options);

const post = () => request(app).post('/api/v1/auth/refresh-token');

const expectAccessTokenFor = (res: request.Response, userId: string) => {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  // SEC-FIX-11: the response now also carries the rotated refresh token.
  expect(Object.keys(res.body.data).sort()).toEqual(['accessToken', 'refreshToken']);
  const decoded = jwt.verify(
    res.body.data.accessToken,
    process.env.JWT_ACCESS_SECRET!,
  ) as jwt.JwtPayload;
  expect(decoded.userId).toBe(userId);
};

const expectRejected = (res: request.Response, status = 401) => {
  expect(res.status).toBe(status);
  expect(res.body.success).toBe(false);
  expect(JSON.stringify(res.body)).not.toContain('accessToken');
};

describe('POST /auth/refresh-token', () => {
  beforeEach(() => {
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
    findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      account({ id: where.id }),
    );
  });

  it('renews from a JSON body token', async () => {
    const res = await post().send({ refreshToken: refreshFor() });
    expectAccessTokenFor(res, USER_ID);
  });

  it('still renews from the cookie with no body', async () => {
    const res = await post().set('Cookie', `refreshToken=${refreshFor()}`);
    expectAccessTokenFor(res, USER_ID);
  });

  it('prefers the cookie when both are sent', async () => {
    const res = await post()
      .set('Cookie', `refreshToken=${refreshFor(USER_ID)}`)
      .send({ refreshToken: refreshFor(OTHER_ID) });
    expectAccessTokenFor(res, USER_ID);
  });

  it('answers 401 without any token', async () => {
    expectRejected(await post());
    expectRejected(await post().send({}));
    expectRejected(await post().send({ refreshToken: '' }));
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('answers 401 for a malformed, wrongly signed or expired body token', async () => {
    expectRejected(await post().send({ refreshToken: 'not-a-jwt' }));
    expectRejected(
      await post().send({ refreshToken: refreshFor(USER_ID, {}, 'wrong-secret') }),
    );
    expectRejected(
      await post().send({ refreshToken: refreshFor(USER_ID, { expiresIn: -10 }) }),
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('does not accept an access token as a refresh token', async () => {
    const access = jwt.sign(
      { userId: USER_ID, role: 'user' },
      process.env.JWT_ACCESS_SECRET!,
    );
    expectRejected(await post().send({ refreshToken: access }));
  });

  it('refuses a blocked or deleted user with a valid body token', async () => {
    findUnique.mockResolvedValue(account({ status: 'blocked' }));
    expectRejected(await post().send({ refreshToken: refreshFor() }), 403);
    findUnique.mockResolvedValue(account({ isDeleted: true }));
    expectRejected(await post().send({ refreshToken: refreshFor() }), 403);
  });

  // MA-3u: the session version must match the current password.
  it('refuses a token from before a password change, or without sv', async () => {
    findUnique.mockResolvedValue(account({ password: 'new-hash' }));
    const stale = await post().send({ refreshToken: refreshFor() });
    expectRejected(stale);
    expect(stale.body.code).toBe('SESSION_REVOKED');
    const legacy = jwt.sign({ userId: USER_ID, role: 'user' }, process.env.JWT_REFRESH_SECRET!);
    expectRejected(await post().send({ refreshToken: legacy }));
  });
});

// A dashboard reload restores the session from the refresh cookie alone, so the
// cookie must be storable and sendable by a browser on another origin.
describe('refresh cookie for a cross-origin dashboard', () => {
  const { refreshCookieOptions, refreshCookieName } = require('@app/modules/auth/auth.cookies');
  const ORIGIN = 'http://localhost:5071';

  beforeEach(() => {
    (prisma.user as any).updateMany.mockResolvedValue({ count: 1 });
    findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      account({ id: where.id }),
    );
  });

  it('is httpOnly everywhere; Secure + SameSite=None only in production', () => {
    expect(refreshCookieOptions('development')).toEqual({
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      path: '/',
    });
    expect(refreshCookieOptions('production')).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/',
    });
  });

  it('rotates the cookie on a credentialed cross-origin refresh', async () => {
    const first = await post()
      .set('Origin', ORIGIN)
      .set('Cookie', `refreshToken=${refreshFor()}`);
    expectAccessTokenFor(first, USER_ID);
    // Without these two headers a browser hides the response and drops the cookie.
    expect(first.headers['access-control-allow-credentials']).toBe('true');
    expect(first.headers['access-control-allow-origin']).toBe(ORIGIN);

    const cookies = ([] as string[]).concat(first.headers['set-cookie'] || []);
    const refreshCookie = cookies.find(c => c.startsWith('borla_refreshToken='))!;
    // one cookie only, under the app's own name
    expect(cookies).toHaveLength(1);
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie).toMatch(/HttpOnly/i);
    expect(refreshCookie).toMatch(/Path=\//);
    expect(refreshCookie).toMatch(/SameSite=Lax/i);
    // http (dev/test): a Secure cookie would never be stored.
    expect(refreshCookie).not.toMatch(/Secure/i);
    expect(refreshCookie.split(';')[0]).toBe(
      `borla_refreshToken=${first.body.data.refreshToken}`,
    );
  });

  it('uses its own cookie name, __Host- prefixed in production', () => {
    expect(refreshCookieName('development')).toBe('borla_refreshToken');
    expect(refreshCookieName('production')).toBe('__Host-borla_refreshToken');
  });

  it('sets no cookie on a refused refresh', async () => {
    const res = await post().set('Origin', ORIGIN);
    expectRejected(res);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
