// MA-3s: notification read is owner-scoped (404 for not-found and not-yours),
// a bad id is 400, booking notifications carry the booking status, and a staff
// status change on a support case notifies the requester.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    notification: {
      updateMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(async ({ data }: any) => ({ id: 'n-new', isRead: false, ...data })),
    },
    booking: { findUnique: jest.fn() },
    supportCase: { findUnique: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('@app/middleware/auth', () => ({
  __esModule: true,
  default:
    () =>
    (req: any, _res: any, next: any) => {
      req.user = { userId: req.headers['x-user'], role: 'user' };
      next();
    },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(async (k: string) =>
    k.endsWith('Minutes') || k.endsWith('Hours') ? 15 : '08:00',
  ),
}));

import express from 'express';
import request from 'supertest';
import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import { notificationRoutes } from '@app/modules/notifications/notification.route';
import { notificationService } from '@app/modules/notifications/notification.service';
import { supportCaseServices } from '@app/modules/supportCases/supportCase.service';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/notifications', notificationRoutes);
app.use(globalErrorHandler);

const OWNER = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);
const NOTE_ID = 'c'.repeat(24);

beforeEach(() => jest.clearAllMocks());

describe('PATCH /notifications/:id/read', () => {
  it('marks the caller own notification read (200), scoped by userId', async () => {
    db.notification.updateMany.mockResolvedValue({ count: 1 });
    db.notification.findFirst.mockResolvedValue({ id: NOTE_ID, userId: OWNER, isRead: true });
    const res = await request(app).patch(`/notifications/${NOTE_ID}/read`).set('x-user', OWNER);
    expect(res.status).toBe(200);
    expect(db.notification.updateMany.mock.calls[0][0].where).toEqual({ id: NOTE_ID, userId: OWNER });
  });

  it("answers 404 for another user's notification", async () => {
    db.notification.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app).patch(`/notifications/${NOTE_ID}/read`).set('x-user', OTHER);
    expect(res.status).toBe(404);
    expect(db.notification.updateMany.mock.calls[0][0].where).toEqual({ id: NOTE_ID, userId: OTHER });
  });

  it('answers 400 for a malformed id without touching the database', async () => {
    const res = await request(app).patch('/notifications/not-an-id/read').set('x-user', OWNER);
    expect(res.status).toBe(400);
    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });

  it('read-all only touches the caller rows', async () => {
    db.notification.updateMany.mockResolvedValue({ count: 3 });
    const res = await request(app).patch('/notifications/read-all').set('x-user', OWNER);
    expect(res.status).toBe(200);
    expect(db.notification.updateMany.mock.calls[0][0].where).toMatchObject({ userId: OWNER });
  });
});

describe('booking status in notification data', () => {
  it('adds the booking status when the caller did not set one', async () => {
    db.booking.findUnique.mockResolvedValue({ status: 'accepted' });
    await notificationService.createNotificationForUsers([OWNER, OTHER], {
      type: 'booking_cancelled',
      title: 't',
      message: 'm',
      data: { bookingId: 'd'.repeat(24) },
    });
    expect(db.booking.findUnique).toHaveBeenCalledTimes(1);
    expect(db.notification.create.mock.calls[0][0].data.data).toMatchObject({
      status: 'accepted',
      bookingStatus: 'accepted',
    });
  });

  it('keeps a caller status (payment outcome) and still adds bookingStatus', async () => {
    db.booking.findUnique.mockResolvedValue({ status: 'completed' });
    await notificationService.createNotificationForUser({
      userId: OWNER,
      type: 'booking_payment_callback_success',
      title: 't',
      message: 'm',
      data: { bookingId: 'd'.repeat(24), status: 'success' },
    });
    expect(db.notification.create.mock.calls[0][0].data.data).toMatchObject({
      status: 'success',
      bookingStatus: 'completed',
    });
  });
});

describe('support case status change', () => {
  it('notifies the requester after the change, without the staff note', async () => {
    const supportCase = {
      id: 'e'.repeat(24),
      caseNumber: 'SC-261118-ABC123',
      requesterId: OWNER,
      status: 'investigating',
      zoneId: null,
      assigneeId: 'f'.repeat(24),
      firstResponseAt: new Date(),
      pausedAt: null,
    };
    db.supportCase.findUnique.mockResolvedValue(supportCase);
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'ev1' });
    const access: any = { userId: 'f'.repeat(24), profiles: [], permissions: new Set(), zoneIds: null };

    await supportCaseServices.changeStatus(
      supportCase.id,
      'resolved',
      'internal: refund approved by finance',
      { userId: 'f'.repeat(24), role: 'admin' },
      access,
    );

    expect(db.notification.create).toHaveBeenCalledTimes(1);
    const created = db.notification.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      userId: OWNER,
      type: 'support_case_update',
      data: { caseId: supportCase.id, status: 'resolved' },
    });
    expect(created.message).not.toContain('internal');
    expect(emitToUser).toHaveBeenCalledWith(OWNER, 'notification:new', expect.anything());
  });
});
