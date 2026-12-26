// STORE-1: report/block in booking chat. Participants only, block hides delivery, staff permission.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    booking: { findUnique: jest.fn(), findFirst: jest.fn() },
    messages: { findUnique: jest.fn(), count: jest.fn() },
    chat: { findFirst: jest.fn() },
    chatReport: { create: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    userBlock: { findMany: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  },
}));
jest.mock('@app/utils/socket', () => ({
  ...jest.requireActual('@app/utils/socket'),
  emitToRooms: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import { emitToRooms } from '@app/utils/socket';
import { PROFILE_PERMISSIONS, ProfileCode } from '@app/modules/access/access.constants';
import { accessServices } from '@app/modules/access/access.service';
import { messageServices } from '@app/modules/messages/message.service';
import { messageControllers } from '@app/modules/messages/message.controller';
import app from '../src/app';

const db = prisma as any;
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const STRANGER = '64b7f0c2a1b2c3d4e5f60803';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';

const token = (userId: string, role = 'user') => {
  db.user.findFirst.mockResolvedValue({ id: userId, role, status: 'active', isDeleted: false, verification: { status: true } });
  return `Bearer ${jwt.sign({ userId, role }, process.env.JWT_ACCESS_SECRET!)}`;
};
const staff = (profile: ProfileCode) => {
  jest.spyOn(accessServices, 'resolveAccess').mockResolvedValue({
    userId: STRANGER, role: 'sub_admin', profiles: [profile], permissions: PROFILE_PERMISSIONS[profile],
    zoneIds: null, isFounder: false, isFounderDeputy: false, legacy: false,
  } as never);
  return token(STRANGER, 'sub_admin');
};
const report = (auth: string) =>
  request(app).post('/api/v1/chat/reports').set('Authorization', auth).send({ bookingId: BOOKING, reason: 'abusive' });

beforeEach(() => {
  jest.clearAllMocks();
  db.booking.findUnique.mockResolvedValue({ id: BOOKING, userId: CUSTOMER, riderId: RIDER });
  db.chatReport.create.mockResolvedValue({ id: 'r1', status: 'open' });
  db.userBlock.findMany.mockResolvedValue([]);
});

it('only the chat participants can report, against the other party', async () => {
  await report(token(STRANGER)).expect(403);
  expect(db.chatReport.create).not.toHaveBeenCalled();
  await report(token(RIDER, 'rider')).expect(201);
  expect(db.chatReport.create.mock.calls[0][0].data).toMatchObject({ reporterId: RIDER, reportedUserId: CUSTOMER });
});

it('only someone who shared a booking can be blocked', async () => {
  db.booking.findFirst.mockResolvedValue(null);
  await request(app).post('/api/v1/chat/blocks').set('Authorization', token(CUSTOMER)).send({ userId: STRANGER }).expect(403);
  expect(db.userBlock.upsert).not.toHaveBeenCalled();
});

it('a blocked sender message is not delivered; unblocked it is', async () => {
  const sent = { id: 'm1', chatId: 'c1', senderId: RIDER, receiverId: CUSTOMER };
  const spy = jest.spyOn(messageServices, 'sendMessage').mockResolvedValue(sent as never);
  const send = async () => {
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn(), locals: {} };
    await new Promise<void>(resolve => {
      res.json.mockImplementation(() => resolve());
      res.send.mockImplementation(() => resolve());
      messageControllers.sendMessage({ user: { userId: RIDER }, params: { bookingId: BOOKING }, body: {} } as never, res, () => resolve());
    });
  };
  db.userBlock.findMany.mockResolvedValue([{ id: 'x' }]);
  await send();
  expect(emitToRooms).not.toHaveBeenCalled();
  expect(db.userBlock.findMany.mock.calls[0][0].where).toEqual({ blockerId: CUSTOMER, blockedId: RIDER });
  db.userBlock.findMany.mockResolvedValue([]);
  await send();
  expect(emitToRooms).toHaveBeenCalledTimes(1);
  spy.mockRestore();
});

it('a block hides the sender from the blocker unread count', async () => {
  const since = new Date('2026-12-01T00:00:00Z');
  db.booking.findUnique.mockResolvedValue({ id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'accepted', createdAt: since });
  db.chat.findFirst.mockResolvedValue({ id: 'c1' });
  db.userBlock.findMany.mockResolvedValue([{ blockedId: RIDER, createdAt: since }]);
  db.messages.count.mockResolvedValue(0);
  await messageServices.getBookingUnreadCount(CUSTOMER, BOOKING);
  expect(db.messages.count.mock.calls[0][0].where.AND[1]).toEqual({
    NOT: { OR: [{ senderId: RIDER, createdAt: { gte: since } }] },
  });
});

it('report review is staff only, by support.cases permission', async () => {
  db.chatReport.findMany.mockResolvedValue([]);
  db.chatReport.count.mockResolvedValue(0);
  await request(app).get('/api/v1/chat/reports').set('Authorization', token(CUSTOMER)).expect(res => {
    expect([401, 403]).toContain(res.status);
  });
  await request(app).get('/api/v1/chat/reports').set('Authorization', staff('CSA')).expect(200);
  // OPM holds view only.
  await request(app).get('/api/v1/chat/reports').set('Authorization', staff('OPM')).expect(200);
  await request(app)
    .patch(`/api/v1/chat/reports/${BOOKING}`)
    .set('Authorization', staff('OPM'))
    .send({ status: 'reviewed' })
    .expect(403);
});
