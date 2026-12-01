// E2E-67: a failed withdrawal tells the rider once (socket + stored
// notification), whichever path fails it. Prisma is an in-memory fake.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('../src/app/modules/payments/hubtel.payoutFee', () => ({
  ...jest.requireActual('../src/app/modules/payments/hubtel.payoutFee'),
  payoutSendPesewas: async (netPesewas: number) => netPesewas,
}));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});
jest.mock('../src/app/utils/socket', () => ({
  ...jest.requireActual('../src/app/utils/socket'),
  emitToUser: jest.fn(),
}));
jest.mock('../src/app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(async () => []) },
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { platformAccount, postJournal, riderAccount } from '../src/app/modules/ledger/ledger.service';
import { settingsServices } from '../src/app/modules/settings/settings.service';
import { notificationService } from '../src/app/modules/notifications/notification.service';
import { reverseWithdrawal, walletServices } from '../src/app/modules/wallets/wallet.service';
import {
  withdrawalFailedNotice,
  withdrawalFailureReason,
} from '../src/app/modules/wallets/withdrawal.notify';
import { flushAfterResponse } from '../src/app/utils/afterResponse';
import { emitToUser } from '../src/app/utils/socket';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const RIDER = '64b7f0c2a1b2c3d4e5f60741';
const withdrawable = () => db.__balance(acc.rider(RIDER, ACCOUNT.withdrawable.code)) as number;
const post = axios.post as jest.Mock;
const emit = emitToUser as jest.Mock;
const notify = notificationService.createNotificationForUsers as jest.Mock;
const SETTINGS: Record<string, number> = { 'payout.minimumAmount': 2000, 'payout.maximumPerDay': 200000 };

beforeEach(async () => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  post.mockReset();
  emit.mockClear();
  notify.mockClear();
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
    value: SETTINGS[key], version: 1,
  })) as any);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  T().user.push({ id: RIDER, name: 'Kojo', phoneNumber: '0240000000', role: 'rider', wallet: { id: 'w1' } });
  await postJournal(db, {
    id: `seed:${Math.random()}`,
    kind: 'momo_received',
    actor: { type: 'system' },
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 10000 },
      { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 10000 },
    ],
  });
});
afterEach(() => jest.restoreAllMocks());

describe('wording (pure)', () => {
  it('names the amount and says the money is back', () => {
    expect(withdrawalFailedNotice(2200, 'payout_failed').message).toBe(
      'Your withdrawal of GHS 22.00 failed; the money is back in your wallet.',
    );
  });
  it('only Hubtel 3050 is passed on; the provider balance text is not', () => {
    expect(withdrawalFailureReason('Hubtel 3050: number not registered for mobile money')).toBe('number_not_registered');
    expect(withdrawalFailureReason('Hubtel 4075: disbursement balance too low')).toBe('payout_failed');
    expect(withdrawalFailureReason(undefined)).toBe('payout_failed');
    expect(withdrawalFailedNotice(2200, 'payout_failed').message).not.toMatch(/balance|Hubtel/i);
  });
});

describe('reverseWithdrawal announces once', () => {
  it('one socket event and one notification, also when the reversal is repeated', async () => {
    post.mockResolvedValue({ data: { ResponseCode: '0001' } });
    const out = await walletServices.requestRiderWithdrawal(RIDER, 22, 'mtn-gh');
    await flushAfterResponse();
    expect(emit).not.toHaveBeenCalledWith(RIDER, 'wallet:withdrawal:failed', expect.anything());
    const txn = T().transaction.find(t => t.type === 'WITHDRAWAL')!;

    const [a, b] = await Promise.all([
      reverseWithdrawal(out.clientReference, 'Hubtel 4075: disbursement balance too low'),
      reverseWithdrawal(out.clientReference, 'Hubtel reported the payout failed'),
    ]);
    expect(await reverseWithdrawal(out.clientReference, 'again')).toBe(false);
    await flushAfterResponse();

    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(withdrawable()).toBe(10000);
    const failedEvents = emit.mock.calls.filter(c => c[1] === 'wallet:withdrawal:failed');
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0][0]).toBe(RIDER);
    expect(failedEvents[0][2]).toEqual({
      transactionId: txn.id,
      amountPesewas: 2200,
      reason: 'payout_failed',
      status: 'failed',
      message: 'Your withdrawal of GHS 22.00 failed; the money is back in your wallet.',
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toEqual([RIDER]);
    expect(notify.mock.calls[0][1]).toMatchObject({
      type: 'wallet_withdrawal_failed',
      data: { transactionId: txn.id, amountPesewas: 2200, reason: 'payout_failed', status: 'failed' },
    });
  });

  it('a reference that is not a pending withdrawal announces nothing', async () => {
    expect(await reverseWithdrawal('WDLnone')).toBe(false);
    await flushAfterResponse();
    expect(emit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
