// P0-RT-5 (K28): device register/unregister and best-effort push.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    device: {
      upsert: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn(),
    },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/middleware/auth', () => ({
  __esModule: true,
  default:
    () =>
    (req: any, _res: any, next: any) => {
      req.user = { userId: req.headers['x-user'], role: 'user' };
      next();
    },
}));

const sendEachForMulticast = jest.fn();
jest.mock('firebase-admin/app', () => ({
  initializeApp: jest.fn(() => ({ name: 'borla-push' })),
  cert: jest.fn((a: unknown) => a),
  getApps: jest.fn(() => []),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(() => ({ sendEachForMulticast })),
}));

import express from 'express';
import request from 'supertest';
import prisma from '@app/shared/prisma';
import config from '@app/config';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import { deviceRoutes } from '@app/modules/devices/device.route';
import { sendPushToUser, resetPushForTests } from '@app/utils/push';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/devices', deviceRoutes);
app.use(globalErrorHandler);

const ALICE = 'a'.repeat(24);
const BOB = 'b'.repeat(24);
const TOKEN = 'fcm-token-1234567890';

const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  jest.clearAllMocks();
  resetPushForTests();
  (config as any).firebase_service_account_json = undefined;
  db.device.upsert.mockImplementation(async ({ create, update }: any) => ({
    id: 'dev1',
    ...create,
    ...update,
  }));
  db.device.findMany.mockResolvedValue([{ id: 'dev1' }]);
  db.device.deleteMany.mockResolvedValue({ count: 0 });
});

describe('POST /devices', () => {
  it('moves a token seen under another user to the caller (upsert by token)', async () => {
    const res = await request(app)
      .post('/devices')
      .set('x-user', BOB)
      .send({ platform: 'android', token: TOKEN, appVersion: '1.2.0' });
    expect(res.status).toBe(200);
    const call = db.device.upsert.mock.calls[0][0];
    expect(call.where).toEqual({ token: TOKEN });
    expect(call.update.userId).toBe(BOB);
    expect(call.create.userId).toBe(BOB);
  });

  it('keeps at most 10 newest devices per user', async () => {
    db.device.findMany.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({ id: `d${i}` })),
    );
    await request(app)
      .post('/devices')
      .set('x-user', ALICE)
      .send({ platform: 'ios', token: TOKEN });
    expect(db.device.deleteMany).toHaveBeenCalledWith({
      where: { userId: ALICE, id: { in: ['d10', 'd11'] } },
    });
  });

  it('rejects a bad platform', async () => {
    const res = await request(app)
      .post('/devices')
      .set('x-user', ALICE)
      .send({ platform: 'web', token: TOKEN });
    expect(res.status).toBe(400);
    expect(db.device.upsert).not.toHaveBeenCalled();
  });
});

describe('DELETE /devices', () => {
  it("only removes the caller's own token and is idempotent", async () => {
    const res = await request(app)
      .delete('/devices')
      .set('x-user', BOB)
      .send({ token: TOKEN });
    expect(res.status).toBe(200);
    expect(db.device.deleteMany).toHaveBeenCalledWith({
      where: { token: TOKEN, userId: BOB },
    });
  });
});

describe('sendPushToUser', () => {
  it('is a silent no-op without the Firebase key', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    sendPushToUser(ALICE, { channel: 'job', type: 't', title: 'a', body: 'b' });
    sendPushToUser(ALICE, { channel: 'job', type: 't', title: 'a', body: 'b' });
    await flush();
    expect(db.device.findMany).not.toHaveBeenCalled();
    expect(sendEachForMulticast).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('is disabled (no throw) when the key is invalid', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    (config as any).firebase_service_account_json = 'not json at all';
    expect(() =>
      sendPushToUser(ALICE, { channel: 'job', type: 't', title: 'a', body: 'b' }),
    ).not.toThrow();
    await flush();
    expect(sendEachForMulticast).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('sends offers as high priority with string-only data', async () => {
    (config as any).firebase_service_account_json = JSON.stringify({ project_id: 'p' });
    db.device.findMany.mockResolvedValue([{ token: 'tok-a' }]);
    sendEachForMulticast.mockResolvedValue({ responses: [{ success: true }] });
    sendPushToUser(ALICE, {
      channel: 'offers',
      type: 'offer.created',
      title: 'New Booking Offer',
      body: 'x',
      data: { jobId: 'j1', deepLink: 'borla://job/j1', amount: 500 },
    });
    await flush();
    await flush();
    const msg = sendEachForMulticast.mock.calls[0][0];
    expect(msg.tokens).toEqual(['tok-a']);
    expect(msg.android).toMatchObject({
      priority: 'high',
      notification: { channelId: 'offers' },
    });
    expect(msg.apns.headers['apns-priority']).toBe('10');
    expect(msg.apns.payload.aps.sound).toBe('dispatch_tone.mp3');
    expect(msg.data).toEqual({
      type: 'offer.created',
      jobId: 'j1',
      deepLink: 'borla://job/j1',
    });
  });

  it('deletes tokens FCM reports as not registered or invalid', async () => {
    (config as any).firebase_service_account_json = Buffer.from(
      JSON.stringify({ project_id: 'p' }),
    ).toString('base64');
    db.device.findMany.mockResolvedValue([
      { token: 'good' },
      { token: 'dead1' },
      { token: 'dead2' },
      { token: 'flaky' },
    ]);
    sendEachForMulticast.mockResolvedValue({
      responses: [
        { success: true },
        { success: false, error: { code: 'messaging/registration-token-not-registered' } },
        { success: false, error: { code: 'messaging/invalid-registration-token' } },
        { success: false, error: { code: 'messaging/internal-error' } },
      ],
    });
    sendPushToUser(ALICE, { channel: 'system', type: 't', title: 'a', body: 'b' });
    await flush();
    await flush();
    await flush();
    expect(db.device.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ['dead1', 'dead2'] } },
    });
  });

  it('never throws when the send fails', async () => {
    (config as any).firebase_service_account_json = JSON.stringify({ project_id: 'p' });
    db.device.findMany.mockResolvedValue([{ token: 'tok' }]);
    sendEachForMulticast.mockRejectedValue(new Error('boom'));
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      sendPushToUser(ALICE, { channel: 'chat', type: 't', title: 'a', body: 'b' }),
    ).not.toThrow();
    await flush();
    await flush();
    err.mockRestore();
  });
});
