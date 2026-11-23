// MA-3u: change-password ends the user's other sessions (refresh and access
// tokens carrying the old `sv`) and returns a fresh pair for this device.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    twoFactor: { findUnique: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { sessionVersionOf } from '@app/modules/auth/user.utils';

const USER_ID = '64b7f0c2a1b2c3d4e5f60790';
const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const update = prisma.user.update as unknown as jest.Mock;

let stored = '';
let oldHash = '';
let families: unknown = null; // SEC-FIX-11: stored refresh families
const account = () => ({
  id: USER_ID,
  name: 'Ama',
  email: 'ama@example.com',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: false,
  verification: { status: true },
  password: stored,
  updatedAt: new Date(),
  refreshFamilies: families,
});

const tokens = (sv: string) => ({
  access: jwt.sign({ userId: USER_ID, role: 'user', sv }, process.env.JWT_ACCESS_SECRET!, {
    expiresIn: '5m',
  }),
  refresh: jwt.sign({ userId: USER_ID, role: 'user', sv }, process.env.JWT_REFRESH_SECRET!),
});

beforeAll(async () => {
  oldHash = await bcrypt.hash('old-pass', 4);
});

beforeEach(() => {
  jest.resetAllMocks();
  (prisma.user as any).updateMany.mockImplementation(
    async ({ data }: { data: { refreshFamilies?: unknown } }) => {
      if (data.refreshFamilies) families = data.refreshFamilies;
      return { count: 1 };
    },
  );
  stored = oldHash;
  families = null;
  findFirst.mockImplementation(async () => account());
  findUnique.mockImplementation(async () => account());
  update.mockImplementation(async ({ data }: { data: { password?: string; refreshFamilies?: unknown } }) => {
    if (data.password) stored = data.password;
    if (data.refreshFamilies) families = data.refreshFamilies;
    return account();
  });
  (prisma.twoFactor.findUnique as unknown as jest.Mock).mockResolvedValue(null);
});

const changePassword = (access: string) =>
  request(app)
    .patch('/api/v1/auth/change-password')
    .set('Authorization', `Bearer ${access}`)
    .send({ oldPassword: 'old-pass', newPassword: 'new-pass-1', confirmPassword: 'new-pass-1' });

const refresh = (token: string) =>
  request(app).post('/api/v1/auth/refresh-token').send({ refreshToken: token });

describe('PATCH /auth/change-password (MA-3u)', () => {
  it('returns a fresh token pair bound to the new password, without the hash', async () => {
    const old = tokens(sessionVersionOf(oldHash));
    const res = await changePassword(old.access);
    expect(res.status).toBe(200);
    expect(stored).not.toBe(oldHash);
    const { accessToken, refreshToken, user } = res.body.data;
    expect(user.password).toBeUndefined();
    const claims = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET!) as jwt.JwtPayload;
    expect(claims.sv).toBe(sessionVersionOf(stored));
    expect(claims.sv).not.toBe(sessionVersionOf(oldHash));
    expect(typeof accessToken).toBe('string');
    expect(res.headers['set-cookie']?.join(';')).toContain('refreshToken=');
  });

  it('ends other sessions: old refresh and access tokens are refused, new ones work', async () => {
    const old = tokens(sessionVersionOf(oldHash));
    const res = await changePassword(old.access);
    expect(res.status).toBe(200);

    const stale = await refresh(old.refresh);
    expect(stale.status).toBe(401);
    expect(stale.body.code).toBe('SESSION_REVOKED');

    const fresh = await refresh(res.body.data.refreshToken);
    expect(fresh.status).toBe(200);
    expect(
      (jwt.decode(fresh.body.data.accessToken) as jwt.JwtPayload).sv,
    ).toBe(sessionVersionOf(stored));

    const staleAccess = await request(app)
      .get('/api/v1/users/my-profile')
      .set('Authorization', `Bearer ${old.access}`);
    expect(staleAccess.status).toBe(401);
    expect(staleAccess.body.code).toBe('SESSION_REVOKED');
  });

  it('keeps the old sessions when the old password is wrong', async () => {
    const old = tokens(sessionVersionOf(oldHash));
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${old.access}`)
      .send({ oldPassword: 'wrong', newPassword: 'new-pass-1', confirmPassword: 'new-pass-1' });
    expect(res.status).toBe(403);
    expect(stored).toBe(oldHash);
    expect((await refresh(old.refresh)).status).toBe(200);
  });
});
