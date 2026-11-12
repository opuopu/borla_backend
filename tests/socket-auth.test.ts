// P0-RT-1 (K23): the socket handshake loads the user and applies the account rules.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { findUnique: jest.fn() } },
}));

import jwt from 'jsonwebtoken';
import prisma from '@app/shared/prisma';
import { authenticateSocketToken } from '../src/app/utils/socket';

const findUnique = (prisma as unknown as { user: { findUnique: jest.Mock } }).user
  .findUnique;
const USER_ID = '64b7f0c2a1b2c3d4e5f60741';
const token = (payload: Record<string, unknown>) =>
  jwt.sign(payload, process.env.JWT_ACCESS_SECRET!);
const user = (over: Record<string, unknown> = {}) => ({
  id: USER_ID,
  email: 'a@b.c',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  verification: { status: true },
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('authenticateSocketToken', () => {
  it('accepts an active verified user and uses the stored role', async () => {
    findUnique.mockResolvedValue(user({ role: 'user' }));
    const s = await authenticateSocketToken(token({ userId: USER_ID, role: 'admin' }));
    expect(s).toMatchObject({ userId: USER_ID, role: 'user' });
  });

  it.each([
    ['no token', null],
    ['a bad signature', jwt.sign({ userId: USER_ID, role: 'user' }, 'wrong')],
    ['an OTP/reset token without a role', 'OTP'],
  ])('rejects %s', async (_label, t) => {
    const tk = t === 'OTP' ? token({ userId: USER_ID, email: 'a@b.c' }) : t;
    await expect(authenticateSocketToken(tk as string | null)).rejects.toThrow(
      /Unauthorized/,
    );
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing user', null, /not found/],
    ['a deleted user', user({ isDeleted: true }), /not found/],
    ['a blocked user', user({ status: 'blocked' }), /blocked/],
    ['an unverified account', user({ verification: { status: false } }), /not verified/],
    ['an unapproved rider', user({ role: 'rider', riderVerified: false }), /pending approval/],
  ])('rejects %s', async (_label, row, msg) => {
    findUnique.mockResolvedValue(row);
    await expect(
      authenticateSocketToken(token({ userId: USER_ID, role: 'user' })),
    ).rejects.toThrow(msg);
  });
});
