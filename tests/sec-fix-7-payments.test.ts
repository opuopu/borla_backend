// SEC-FIX-7: transaction status sync is owner-or-finance-staff only with a
// per-reference cooldown; the admin bonus send validates integer pesewas and is
// idempotent on the Idempotency-Key. Prisma and axios are mocked (no Hubtel).
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
// P1-MON-HUB6: this file pins payout.feeMode = on_top (the request Amount is
// the payout itself). The from_principal mode is in hubtel-fee-mode.test.ts.
jest.mock('../src/app/modules/payments/hubtel.payoutFee', () => ({
  ...jest.requireActual('../src/app/modules/payments/hubtel.payoutFee'),
  payoutSendPesewas: async (netPesewas: number) => netPesewas,
}));
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findUnique: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    transaction: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));
jest.mock('@app/modules/auth/twofactor.service', () => ({
  twoFactorServices: { isEnabled: jest.fn().mockResolvedValue(true) },
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import config from '../src/app/config';
import app from '../src/app';

const http = axios as unknown as { get: jest.Mock; post: jest.Mock };
const db = prisma as unknown as {
  user: { findFirst: jest.Mock; findUnique: jest.Mock };
  staffAccess: { findUnique: jest.Mock };
  auditLog: { create: jest.Mock };
  transaction: Record<'findUnique' | 'create' | 'update' | 'updateMany', jest.Mock>;
};

const OWNER = '64b7f0c2a1b2c3d4e5f60001';
const OTHER = '64b7f0c2a1b2c3d4e5f60002';
const RIDER = '64b7f0c2a1b2c3d4e5f60003';

const bearer = (userId: string, role: string) =>
  `Bearer ${jwt.sign({ userId, role, mfa: true }, process.env.JWT_ACCESS_SECRET!)}`;

const signedInAs = (userId: string, role: string) => {
  db.user.findFirst.mockResolvedValue({
    id: userId,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return bearer(userId, role);
};

const txn = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  userId: OWNER,
  riderId: null,
  type: 'RIDE_PAYMENT',
  status: 'pending',
  amount: 40,
  amountPesewas: 4000,
  reference: 'REF-1',
  lastCheckedAt: null,
  ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  (config as unknown as Record<string, string>).HUBTEL_API_ID = 'id';
  (config as unknown as Record<string, string>).HUBTEL_API_KEY = 'key';
  (config as unknown as Record<string, string>).HUBTEL_POS_ID = 'pos';
  db.transaction.update.mockResolvedValue({});
  db.transaction.updateMany.mockResolvedValue({ count: 1 });
  db.auditLog.create.mockResolvedValue({});
  http.get.mockResolvedValue({ data: { data: { status: 'Unpaid' } } });
});

describe('GET /payments/verify/:clientReference', () => {
  it('answers 404 and makes no Hubtel call for a user who does not own the transaction', async () => {
    db.transaction.findUnique.mockResolvedValue(txn());
    const res = await request(app)
      .get('/api/v1/payments/verify/REF-1')
      .set('Authorization', signedInAs(OTHER, 'user'));
    expect(res.status).toBe(404);
    expect(http.get).not.toHaveBeenCalled();
    expect(db.transaction.update).not.toHaveBeenCalled();
  });

  it('answers the same 404 for a reference that does not exist', async () => {
    db.transaction.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .get('/api/v1/payments/verify/NOPE')
      .set('Authorization', signedInAs(OTHER, 'user'));
    expect(res.status).toBe(404);
    expect(http.get).not.toHaveBeenCalled();
  });

  it('lets the owner check once, then the cooldown stops a second Hubtel call', async () => {
    const token = signedInAs(OWNER, 'user');
    db.transaction.findUnique.mockResolvedValueOnce(txn());
    const first = await request(app).get('/api/v1/payments/verify/REF-1').set('Authorization', token);
    expect(first.status).toBe(200);
    expect(http.get).toHaveBeenCalledTimes(1);

    // The atomic claim finds lastCheckedAt inside the cooldown: nothing matches.
    db.transaction.findUnique.mockResolvedValueOnce(txn({ lastCheckedAt: new Date() }));
    db.transaction.updateMany.mockResolvedValueOnce({ count: 0 });
    const second = await request(app).get('/api/v1/payments/verify/REF-1').set('Authorization', token);
    expect(second.status).toBe(200);
    expect(second.body.data.status).toBe('throttled');
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('lets only one of two concurrent verify calls reach Hubtel', async () => {
    const token = signedInAs(OWNER, 'user');
    db.transaction.findUnique.mockResolvedValue(txn());
    db.transaction.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });
    const [a, b] = await Promise.all([
      request(app).get('/api/v1/payments/verify/REF-1').set('Authorization', token),
      request(app).get('/api/v1/payments/verify/REF-1').set('Authorization', token),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect([a.body.data.status, b.body.data.status].filter(x => x === 'throttled')).toHaveLength(1);
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it('lets staff who may view payments check another user\'s transaction, and refuses staff who may not', async () => {
    db.transaction.findUnique.mockResolvedValue(txn());
    // CSA (support) has no ledger.view:view; FAN (finance analyst) has it.
    db.staffAccess.findUnique.mockResolvedValue({
      profiles: ['FAN'],
      zoneIds: [],
      allZones: true,
      isFounderDeputy: false,
    });
    const allowed = await request(app)
      .get('/api/v1/payments/verify/REF-1')
      .set('Authorization', signedInAs(OTHER, 'sub_admin'));
    expect(allowed.status).toBe(200);
    expect(http.get).toHaveBeenCalledTimes(1);

    http.get.mockClear();
    db.staffAccess.findUnique.mockResolvedValue({
      profiles: ['DSP'],
      zoneIds: [],
      allZones: true,
      isFounderDeputy: false,
    });
    const refused = await request(app)
      .get('/api/v1/payments/verify/REF-1')
      .set('Authorization', signedInAs(OTHER, 'sub_admin'));
    expect(refused.status).toBe(404);
    expect(http.get).not.toHaveBeenCalled();
  });
});

describe('POST /wallets/assign-bonus', () => {
  const send = (body: Record<string, unknown>, key: string | null = 'bonus-key-0001') => {
    const r = request(app)
      .post('/api/v1/wallets/assign-bonus')
      .set('Authorization', signedInAs(OTHER, 'admin'));
    if (key) r.set('Idempotency-Key', key);
    return r.send(body);
  };

  it.each([
    ['negative', -500],
    ['zero', 0],
    ['float', 12.5],
    ['NaN-like string', 'NaN'],
    ['null', null],
    ['over the maximum', 100_001],
  ])('rejects an amount that is %s with 400 and sends nothing', async (_name, amountPesewas) => {
    const res = await send({ riderId: RIDER, amountPesewas, reason: 'weekly' });
    expect(res.status).toBe(400);
    expect(http.post).not.toHaveBeenCalled();
    expect(db.transaction.create).not.toHaveBeenCalled();
  });

  it('rejects a bad rider id and a missing Idempotency-Key with 400', async () => {
    const badId = await send({ riderId: 'x', amountPesewas: 500, reason: 'weekly' });
    expect(badId.status).toBe(400);
    const noKey = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' }, null);
    expect(noKey.status).toBe(400);
    expect(noKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('sends once for the same Idempotency-Key and replays the first result', async () => {
    const rows = new Map<string, Record<string, unknown>>();
    db.transaction.findUnique.mockImplementation(async ({ where }) => rows.get(where.reference) ?? null);
    db.transaction.create.mockImplementation(async ({ data }) => {
      const row = { id: `t-${rows.size + 1}`, ...data };
      rows.set(data.reference, row);
      return row;
    });
    db.user.findUnique.mockResolvedValue({
      id: RIDER,
      role: 'rider',
      name: 'Rider',
      email: 'r@x.test',
      phoneNumber: '+233200000000',
      payoutChannel: 'mtn-gh',
    });
    http.post.mockResolvedValue({ data: { ResponseCode: '0001' } });

    const body = { riderId: RIDER, amountPesewas: 2500, reason: 'weekly' };
    const first = await send(body);
    const second = await send(body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(first.body.data.clientReference).toBe(second.body.data.clientReference);
    expect(first.body.data.duplicate).toBe(false);
    expect(second.body.data.duplicate).toBe(true);
    expect([...rows.values()][0]).toMatchObject({ amountPesewas: 2500, type: 'BONUS' });
    // Hubtel receives GHS from integer pesewas.
    expect(http.post.mock.calls[0][1].Amount).toBe(25);
    expect(http.post.mock.calls[0][1].Channel).toBe('mtn-gh');
    expect(http.post.mock.calls[0][2].timeout).toBeGreaterThan(0);
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({
      actorId: OTHER,
      action: 'wallet.bonus.sent',
    });
  });

  const riderWithDetails = (over: Record<string, unknown> = {}) =>
    db.user.findUnique.mockResolvedValue({
      id: RIDER,
      role: 'rider',
      name: 'Rider',
      email: 'r@x.test',
      phoneNumber: '+233200000000',
      payoutChannel: 'mtn-gh',
      ...over,
    });

  it('leaves the row pending on a 409 provider reply and never passes the status through', async () => {
    db.transaction.findUnique.mockResolvedValue(null);
    db.transaction.create.mockResolvedValue({ id: 't1' });
    riderWithDetails();
    http.post.mockRejectedValue({ response: { status: 409, data: { message: 'dup' } } });
    const res = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('PROVIDER_ERROR');
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
  });

  it('marks the row failed on a clear 4xx refusal and still answers 502 PROVIDER_ERROR', async () => {
    db.transaction.findUnique.mockResolvedValue(null);
    db.transaction.create.mockResolvedValue({ id: 't1' });
    riderWithDetails();
    http.post.mockRejectedValue({ response: { status: 401, data: {} } });
    const res = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('PROVIDER_ERROR');
    expect(db.transaction.updateMany).toHaveBeenCalledWith({
      where: { id: 't1', status: 'pending' },
      data: expect.objectContaining({ status: 'failed' }),
    });
  });

  it('answers 409 when the same key is replayed after the bonus failed', async () => {
    db.transaction.findUnique.mockResolvedValue({
      id: 't1',
      userId: RIDER,
      amountPesewas: 500,
      status: 'failed',
    });
    const res = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BONUS_FAILED_RETRY_NEW_KEY');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('answers 400 before any row exists when the rider has no phone or payout channel', async () => {
    db.transaction.findUnique.mockResolvedValue(null);
    riderWithDetails({ phoneNumber: null });
    const noPhone = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' });
    riderWithDetails({ payoutChannel: null });
    const noChannel = await send({ riderId: RIDER, amountPesewas: 500, reason: 'weekly' });
    expect(noPhone.status).toBe(400);
    expect(noChannel.status).toBe(400);
    expect(db.transaction.create).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
  });

  it('refuses the same key reused for a different amount (409) without sending', async () => {
    db.transaction.findUnique.mockResolvedValue({
      id: 't1',
      userId: RIDER,
      amountPesewas: 2500,
      status: 'pending',
    });
    const res = await send({ riderId: RIDER, amountPesewas: 9000, reason: 'weekly' });
    expect(res.status).toBe(409);
    expect(http.post).not.toHaveBeenCalled();
  });
});
