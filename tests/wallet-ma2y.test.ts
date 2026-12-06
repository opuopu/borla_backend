// MA-2y: withdraw channel check, validated + idempotent top-up, rider payout
// options, account code on wallet entries. Prisma is the in-memory fake.
// P1-MON-HUB6: this file pins payout.feeMode = on_top (the request Amount is
// the payout itself). The from_principal mode is in hubtel-fee-mode.test.ts.
jest.mock('../src/app/modules/payments/hubtel.payoutFee', () => ({
  ...jest.requireActual('../src/app/modules/payments/hubtel.payoutFee'),
  payoutSendPesewas: async (netPesewas: number) => netPesewas,
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});

import request from 'supertest';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import prisma from '@app/shared/prisma';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { accountCodeOf, platformAccount, postJournal, riderAccount } from '../src/app/modules/ledger/ledger.service';
import { settingsServices } from '../src/app/modules/settings/settings.service';
import { walletServices } from '../src/app/modules/wallets/wallet.service';
import app from '../src/app';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const post = axios.post as jest.Mock;
const RIDER = '64b7f0c2a1b2c3d4e5f60741';
const SETTINGS: Record<string, number> = {
  'payout.minimumAmount': 2000,
  'payout.maximumPerDay': 200000,
  'payout.extraWithdrawalFee': 150,
};
const bearer = () => `Bearer ${jwt.sign({ userId: RIDER, role: 'rider' }, process.env.JWT_ACCESS_SECRET!)}`;
const hubtelOk = (n = 1) => ({ data: { data: { checkoutUrl: `https://pay.example/${n}`, checkoutId: `chk-${n}` } } });

const fundWithdrawable = (amountPesewas: number) =>
  postJournal(db, {
    id: `seed:${Math.random()}`,
    kind: 'momo_received',
    actor: { type: 'system' },
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas },
      { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas },
    ],
  });

beforeEach(() => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  post.mockReset();
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
    value: SETTINGS[key],
    version: 1,
  })) as any);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  T().user.push({
    id: RIDER,
    name: 'Ama',
    phoneNumber: '0240000000',
    role: 'rider',
    status: 'active',
    isDeleted: false,
    riderVerified: true,
    verification: { status: true },
    payoutChannel: 'vodafone-gh',
    wallet: { id: 'w1' },
  });
});
afterEach(() => jest.restoreAllMocks());

describe('withdraw channel', () => {
  it('route rejects a channel outside PAYOUT_CHANNELS with INVALID_CHANNEL', async () => {
    const res = await request(app)
      .post('/api/v1/wallets/withdraw')
      .set('Authorization', bearer())
      .send({ amount: 50, channel: 'airtel-ke' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_CHANNEL');
    expect(post).not.toHaveBeenCalled();
    expect(T().transaction).toHaveLength(0);
  });

  it('service also refuses it before holding anything', async () => {
    await fundWithdrawable(10000);
    await expect(walletServices.requestRiderWithdrawal(RIDER, 50, 'bank')).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_CHANNEL',
    });
    expect(T().transaction).toHaveLength(0);
  });
});

describe('top-up', () => {
  it('validates the amount on the route (more than 2 decimals, zero, text)', async () => {
    for (const amount of ['10.005', 0, 'abc', -5]) {
      const res = await request(app)
        .post('/api/v1/wallets/top-up')
        .set('Authorization', bearer())
        .send({ amount });
      expect(res.status).toBe(400);
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('converts GHS to pesewas and records the intent', async () => {
    post.mockResolvedValue(hubtelOk());
    const res = await request(app)
      .post('/api/v1/wallets/top-up')
      .set('Authorization', bearer())
      .send({ amount: '25.50' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ checkoutUrl: 'https://pay.example/1', amountPesewas: 2550, duplicate: false });
    expect(post.mock.calls[0][1].totalAmount).toBe(25.5);
    expect(T().transaction[0]).toMatchObject({ type: 'TOPUP', status: 'pending', amountPesewas: 2550, checkoutId: 'chk-1' });
  });

  it('keeps the existing minimum (GHS 1.00)', async () => {
    await expect(walletServices.initiateRiderTopUp(RIDER, 99)).rejects.toMatchObject({ statusCode: 400 });
    expect(post).not.toHaveBeenCalled();
  });

  it('repeat with the same Idempotency-Key returns the first intent and opens no second checkout', async () => {
    post.mockResolvedValueOnce(hubtelOk(1)).mockResolvedValueOnce(hubtelOk(2));
    const send = () =>
      request(app)
        .post('/api/v1/wallets/top-up')
        .set('Authorization', bearer())
        .set('Idempotency-Key', 'tap-123')
        .send({ amount: 30 });
    const first = await send();
    const second = await send();
    expect(first.body.data.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({
      duplicate: true,
      clientReference: first.body.data.clientReference,
      amountPesewas: 3000,
      status: 'pending',
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(T().transaction).toHaveLength(1);
  });

  it('the same key from another user is a different intent', async () => {
    post.mockResolvedValue(hubtelOk());
    const a = await walletServices.initiateRiderTopUp(RIDER, 1000, 'k');
    T().user.push({ id: '64b7f0c2a1b2c3d4e5f60742', name: 'B', role: 'rider' });
    const b = await walletServices.initiateRiderTopUp('64b7f0c2a1b2c3d4e5f60742', 1000, 'k');
    expect(a.clientReference).not.toBe(b.clientReference);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('a Hubtel refusal closes the intent as failed; nothing is credited', async () => {
    post.mockRejectedValue({ response: { status: 400, data: {} } });
    await expect(walletServices.initiateRiderTopUp(RIDER, 1000, 'k1')).rejects.toMatchObject({
      statusCode: 502,
      code: 'PROVIDER_ERROR',
    });
    expect(T().transaction[0].status).toBe('failed');
    expect(T().ledgerJournal).toHaveLength(0);
    // Retrying the refused key asks for a new key instead of looping.
    await expect(walletServices.initiateRiderTopUp(RIDER, 1000, 'k1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'TOPUP_FAILED_RETRY_NEW_KEY',
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('the same key with a different amount is a 409', async () => {
    post.mockResolvedValue(hubtelOk());
    await walletServices.initiateRiderTopUp(RIDER, 1000, 'k2');
    await expect(walletServices.initiateRiderTopUp(RIDER, 2000, 'k2')).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('GET /wallets/me/payout-options', () => {
  it('returns channels, saved channel and limits in pesewas from settings', async () => {
    await fundWithdrawable(10000);
    post.mockResolvedValue({ data: { ResponseCode: '0001' } });
    await walletServices.requestRiderWithdrawal(RIDER, 30, 'mtn-gh');

    const res = await request(app).get('/api/v1/wallets/me/payout-options').set('Authorization', bearer());
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      currency: 'GHS',
      channels: ['mtn-gh', 'vodafone-gh', 'tigo-gh'],
      savedChannel: 'vodafone-gh',
      withdrawMinimumPesewas: 2000,
      dailyMaximumPesewas: 200000,
      withdrawnTodayPesewas: 3000,
      remainingTodayPesewas: 197000,
      topUpMinimumPesewas: 100,
      payoutScheduledTime: null,
    });
    // CD-108: the never-charged extra withdrawal fee is not returned.
    expect(res.body.data).not.toHaveProperty('extraWithdrawalFeePesewas');
  });
});

describe('GET /ledger/me/entries', () => {
  it('adds accountCode parsed from the account id', async () => {
    await fundWithdrawable(500);
    const res = await request(app).get('/api/v1/ledger/me/entries').set('Authorization', bearer());
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ accountCode: ACCOUNT.withdrawable.code, amountPesewas: 500 });
    expect(res.body.data[0].accountId).toBeDefined();
  });

  it('accountCodeOf handles malformed ids', () => {
    expect(accountCodeOf('rider:abc:WITHDRAWABLE:GHS')).toBe('WITHDRAWABLE');
    expect(accountCodeOf('nonsense')).toBeNull();
  });
});
