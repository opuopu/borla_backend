// P0-RT-2 (K12, K24): only participants (or staff, for support chats) join chat rooms.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { chat: { findUnique: jest.fn() }, user: { findUnique: jest.fn() } },
}));

import prisma from '@app/shared/prisma';
import { canJoinChat } from '../src/app/utils/socket';

const findChat = (prisma as unknown as { chat: { findUnique: jest.Mock } }).chat
  .findUnique;
const CHAT = '64b7f0c2a1b2c3d4e5f60750';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60751';
const RIDER = '64b7f0c2a1b2c3d4e5f60752';
const ADMIN = '64b7f0c2a1b2c3d4e5f60753';
const OTHER = '64b7f0c2a1b2c3d4e5f60754';
const p = (userId: string, role: string) => ({ userId, user: { role } });

const bookingChat = { participants: [p(CUSTOMER, 'user'), p(RIDER, 'rider')] };
const supportChat = { participants: [p(CUSTOMER, 'user'), p(ADMIN, 'admin')] };

beforeEach(() => jest.clearAllMocks());

describe('canJoinChat', () => {
  it('lets a participant join', async () => {
    findChat.mockResolvedValue(bookingChat);
    await expect(canJoinChat(RIDER, 'rider', CHAT)).resolves.toBe(true);
  });

  it('refuses a non-participant customer or rider', async () => {
    findChat.mockResolvedValue(bookingChat);
    await expect(canJoinChat(OTHER, 'user', CHAT)).resolves.toBe(false);
    await expect(canJoinChat(OTHER, 'rider', CHAT)).resolves.toBe(false);
  });

  it('lets any staff member join a support chat', async () => {
    findChat.mockResolvedValue(supportChat);
    await expect(canJoinChat(OTHER, 'sub_admin', CHAT)).resolves.toBe(true);
  });

  it('does not let staff join a booking chat they are not in', async () => {
    findChat.mockResolvedValue(bookingChat);
    await expect(canJoinChat(OTHER, 'admin', CHAT)).resolves.toBe(false);
  });

  it('refuses unknown chats and malformed ids without a bad query', async () => {
    findChat.mockResolvedValue(null);
    await expect(canJoinChat(CUSTOMER, 'user', CHAT)).resolves.toBe(false);
    await expect(canJoinChat(CUSTOMER, 'user', 'not-an-id')).resolves.toBe(false);
    expect(findChat).toHaveBeenCalledTimes(1);
  });
});
