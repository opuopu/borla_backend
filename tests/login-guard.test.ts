// P0-SEC-6 (K15): blocked users and unapproved riders get no tokens.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { findFirst: jest.fn(), findUnique: jest.fn() } },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';

const USER_ID = '64b7f0c2a1b2c3d4e5f60730';
let hash = '';
beforeAll(async () => {
  hash = await bcrypt.hash('secret-pass', 4);
});

const account = (over: Record<string, unknown>) => ({
  id: USER_ID,
  email: 'rider@example.com',
  password: hash,
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  verification: { status: true },
  ...over,
});

const login = () =>
  request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'rider@example.com', password: 'secret-pass' });

describe('POST /auth/login', () => {
  it('refuses a blocked user with the right password', async () => {
    (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue(
      account({ status: 'blocked' }),
    );
    const res = await login();
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('accessToken');
  });

  it('refuses a rider not yet approved', async () => {
    (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue(
      account({ role: 'rider', riderVerified: false }),
    );
    const res = await login();
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/pending admin approval/);
  });
});

describe('POST /auth/refresh-token', () => {
  it('refuses to renew for a user blocked after login', async () => {
    (prisma.user.findUnique as unknown as jest.Mock).mockResolvedValue(
      account({ status: 'blocked' }),
    );
    const refresh = jwt.sign(
      { userId: USER_ID, role: 'user' },
      process.env.JWT_REFRESH_SECRET!,
    );
    const res = await request(app)
      .post('/api/v1/auth/refresh-token')
      .set('Cookie', `refreshToken=${refresh}`);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('accessToken');
  });
});
