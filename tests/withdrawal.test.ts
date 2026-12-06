// P0-MONEY-1 (K1) on the P1-MON-2 ledger: hold before send, reverse once on
// failure, idempotent retry. Prisma is an in-memory fake.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
// P1-MON-HUB6: this file pins payout.feeMode = on_top (the request Amount is
// the payout itself). The from_principal mode is in hubtel-fee-mode.test.ts.
jest.mock('../src/app/modules/payments/hubtel.payoutFee', () => ({
  ...jest.requireActual('../src/app/modules/payments/hubtel.payoutFee'),
  payoutSendPesewas: async (netPesewas: number) => netPesewas,
}));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});

import axios from 'axios';
import prisma from '@app/shared/prisma';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { platformAccount, postJournal, riderAccount } from '../src/app/modules/ledger/ledger.service';
import { settingsServices } from '../src/app/modules/settings/settings.service';
import { walletServices } from '../src/app/modules/wallets/wallet.service';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const bal = (code: string) => db.__balance(acc.rider(RIDER, code)) as number;
const withdrawable = () => bal(ACCOUNT.withdrawable.code);
const inTransit = () => bal(ACCOUNT.payoutInTransit.code);
const journalIds = () => T().ledgerJournal.map(j => j.id);
const post = axios.post as jest.Mock;
const get = axios.get as jest.Mock;
const RIDER = '64b7f0c2a1b2c3d4e5f60740';

const SETTINGS: Record<string, number> = { 'payout.minimumAmount': 2000, 'payout.maximumPerDay': 200000 };

const fund = (amountPesewas: number) =>
  postJournal(db, {
    id: `seed:${Math.random()}`,
    kind: 'momo_received',
    actor: { type: 'system' },
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas },
      { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas },
    ],
  });

beforeEach(async () => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  post.mockReset();
  get.mockReset();
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
    value: SETTINGS[key], version: 1,
  })) as any);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  T().user.push({ id: RIDER, name: 'Kojo', phoneNumber: '0240000000', role: 'rider', wallet: { id: 'w1' } });
  await fund(10000); // GHS 100 withdrawable
});
afterEach(() => jest.restoreAllMocks());

const wdTxn = () => T().transaction.find(t => t.type === 'WITHDRAWAL')!;

describe('requestRiderWithdrawal', () => {
  it('holds the amount on the ledger before calling Hubtel', async () => {
    let atSend: { withdrawable: number; inTransit: number; journals: string[] } | undefined;
    post.mockImplementation(async () => {
      atSend = { withdrawable: withdrawable(), inTransit: inTransit(), journals: journalIds() };
      return { data: { ResponseCode: '0001' } };
    });

    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');

    expect(out).toMatchObject({ status: 'pending', amount: 50 });
    expect(atSend).toBeDefined();
    expect(atSend!.withdrawable).toBe(5000);
    expect(atSend!.inTransit).toBe(5000);
    expect(atSend!.journals).toContain(`wd:${wdTxn().id}:hold`);
    expect(wdTxn()).toMatchObject({ status: 'pending', amountPesewas: 5000, userId: RIDER });
    expect(post.mock.calls[0][1].ClientReference).toBe(out.clientReference);
    expect(post.mock.calls[0][1].Amount).toBe(50);
  });

  it('insufficient withdrawable earnings -> 400 and Hubtel is not called', async () => {
    await expect(walletServices.requestRiderWithdrawal(RIDER, 150, 'mtn-gh')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/Not enough withdrawable/),
    });
    expect(post).not.toHaveBeenCalled();
    expect(withdrawable()).toBe(10000);
    expect(inTransit()).toBe(0);
    expect(T().transaction).toHaveLength(0); // rolled back with the refused hold
  });

  it('below the minimum payout -> 400 and nothing is held or sent', async () => {
    await expect(walletServices.requestRiderWithdrawal(RIDER, 19.99, 'mtn-gh')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/minimum withdrawal is GHS 20\.00/),
    });
    expect(post).not.toHaveBeenCalled();
    expect(withdrawable()).toBe(10000);
    expect(T().transaction).toHaveLength(0);
  });

  it('refuses a withdrawal that would exceed the daily maximum', async () => {
    SETTINGS['payout.maximumPerDay'] = 6000;
    try {
      post.mockResolvedValue({ data: { ResponseCode: '0001' } });
      await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
      await expect(walletServices.requestRiderWithdrawal(RIDER, 20, 'mtn-gh')).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/daily withdrawal limit/),
      });
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      SETTINGS['payout.maximumPerDay'] = 200000;
    }
  });

  it('rejects amounts with more than 2 decimals', async () => {
    await expect(walletServices.requestRiderWithdrawal(RIDER, 10.005, 'mtn-gh')).rejects.toThrow(/2 decimals/);
  });

  it('reverses exactly once when Hubtel rejects the request (4xx)', async () => {
    post.mockRejectedValue({ response: { status: 400, data: { ResponseCode: '4000' } } });

    await expect(walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh')).rejects.toThrow(/restored/);

    const id = wdTxn().id;
    expect(wdTxn().status).toBe('failed');
    expect(withdrawable()).toBe(10000);
    expect(inTransit()).toBe(0);
    expect(journalIds().filter(j => j.startsWith(`wd:${id}`)).sort()).toEqual([`wd:${id}:failed`, `wd:${id}:hold`]);

    // A later failed status report cannot credit a second time.
    get.mockResolvedValue({ data: { data: { transactionStatus: 'failed' } } });
    await walletServices.syncWithdrawalOrBonusStatus(wdTxn().reference);
    expect(withdrawable()).toBe(10000);
  });

  it('keeps the hold when the outcome is unknown (timeout)', async () => {
    post.mockRejectedValue({ code: 'ECONNABORTED' });
    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    expect(out.status).toBe('pending');
    expect(wdTxn().status).toBe('pending');
    expect(withdrawable()).toBe(5000);
    expect(inTransit()).toBe(5000);
    expect(journalIds().some(j => j.endsWith(':failed'))).toBe(false);
  });

  it('a retry with the same Idempotency-Key does not hold or send again', async () => {
    post.mockResolvedValue({ data: { ResponseCode: '0001' } });
    await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'key-1');
    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'key-1');
    expect(out.duplicate).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(T().transaction.filter(t => t.type === 'WITHDRAWAL')).toHaveLength(1);
    expect(withdrawable()).toBe(5000);
  });
});

describe('settling via Hubtel status (callback or verify)', () => {
  const requested = async () => {
    post.mockResolvedValue({ data: { ResponseCode: '0001' } });
    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    return out.clientReference as string;
  };

  it('success completes the withdrawal once: payout in transit -> provider', async () => {
    const ref = await requested();
    get.mockResolvedValue({ data: { data: { transactionStatus: 'success', TransactionId: 'h1' } } });

    const first = await walletServices.syncWithdrawalOrBonusStatus(ref);
    const second = await walletServices.syncWithdrawalOrBonusStatus(ref);

    expect(first).toMatchObject({ success: true, status: 'success' });
    // An already-settled payout answers success (nothing is posted again).
    expect(second).toMatchObject({ success: true, status: 'success' });
    const id = wdTxn().id;
    expect(wdTxn()).toMatchObject({ status: 'success', hubtelId: 'h1' });
    expect(journalIds().filter(j => j === `wd:${id}:paid`)).toHaveLength(1);
    expect(inTransit()).toBe(0);
    expect(withdrawable()).toBe(5000);
    expect(db.__balance(acc.platform(ACCOUNT.providerCollection.code))).toBe(10000 - 5000);
  });

  it('a confirmed failure credits back exactly once', async () => {
    const ref = await requested();
    get.mockResolvedValue({ data: { data: { transactionStatus: 'failed' } } });

    const first = await walletServices.syncWithdrawalOrBonusStatus(ref);
    await walletServices.syncWithdrawalOrBonusStatus(ref);

    expect(first).toMatchObject({ status: 'failed', message: 'Transaction failed and rider refunded.' });
    const id = wdTxn().id;
    expect(wdTxn().status).toBe('failed');
    expect(journalIds().filter(j => j === `wd:${id}:failed`)).toHaveLength(1);
    expect(withdrawable()).toBe(10000);
    expect(inTransit()).toBe(0);
  });

  it('success after a reported failure takes the earnings back once (late success)', async () => {
    const ref = await requested();
    get.mockResolvedValue({ data: { data: { transactionStatus: 'failed' } } });
    await walletServices.syncWithdrawalOrBonusStatus(ref);
    expect(withdrawable()).toBe(10000);

    get.mockResolvedValue({ data: { data: { transactionStatus: 'success', TransactionId: 'h2' } } });
    await walletServices.syncWithdrawalOrBonusStatus(ref);
    await walletServices.syncWithdrawalOrBonusStatus(ref);

    const id = wdTxn().id;
    expect(wdTxn().status).toBe('success');
    expect(journalIds().filter(j => j === `wd:${id}:paid-after-failure`)).toHaveLength(1);
    expect(withdrawable()).toBe(5000);
    expect(inTransit()).toBe(0);
  });

  it('a restricted or frozen rider can still withdraw verified earnings (CD-59)', async () => {
    T().user.find(u => u.id === RIDER)!.riskStatus = 'frozen';
    post.mockResolvedValue({ data: { ResponseCode: '0001' } });
    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    expect(out).toMatchObject({ status: 'pending', amount: 50 });
    expect(withdrawable()).toBe(5000);
  });

  it('a failed bonus is never credited to the rider ledger', async () => {
    T().transaction.push({ id: 'b1', reference: 'BNS-x', type: 'BONUS', status: 'pending', userId: RIDER, amount: 50 });
    get.mockResolvedValue({ data: { data: { transactionStatus: 'failed' } } });
    const before = withdrawable();
    await walletServices.syncWithdrawalOrBonusStatus('BNS-x');
    expect(T().transaction.find(t => t.id === 'b1')!.status).toBe('failed');
    expect(withdrawable()).toBe(before);
  });
});
