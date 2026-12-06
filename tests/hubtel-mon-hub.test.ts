// P1-MON-HUB (CD-116): Hubtel developer docs + sandbox. Core rules only:
// reference format, URL per environment, Send Money answer mapping, and the
// refund-by-Send-Money path sending at most once per refund.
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
jest.mock('../src/app/modules/settings/settings.service', () => ({
  ...jest.requireActual('../src/app/modules/settings/settings.service'),
  getSetting: jest.fn(),
}));
// The Finance case of an unrecovered payout is opened through the support
// module (lazy import); only its three helpers are needed here.
jest.mock('../src/app/modules/supportCases/supportCase.service', () => ({
  __esModule: true,
  newCaseNumber: () => 'SC-TEST-1',
  initialDue: async () => ({}),
  addEvent: jest.fn(async () => undefined),
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import config from '../src/app/config';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { customerAccount, platformAccount, postJournal, riderAccount } from '../src/app/modules/ledger/ledger.service';
import { holdWithdrawal, moneyPostings } from '../src/app/modules/ledger/ledger.postings';
import crypto from 'crypto';
import { reverseWithdrawal, walletServices } from '../src/app/modules/wallets/wallet.service';
import { executePayoutRelease, runPayoutStatusSweep } from '../src/app/modules/wallets/payout.sweep';
import { fetchSendMoneyStatus } from '../src/app/modules/payments/hubtel.sendMoney';
import { getSetting } from '../src/app/modules/settings/settings.service';
import {
  confirmProviderRefunds,
  processProviderQueue,
  refundPayoutReference,
  refundServices,
} from '../src/app/modules/refunds/refund.service';
import {
  classifyPayoutResponse,
  hubtelEnv,
  hubtelReference,
  hubtelUrl,
  isHubtelReference,
  momoChannelOfMsisdn,
  payoutFailureCode,
  payoutStatusResponseOk,
} from '../src/app/utils/hubtel';
import { isListedCallbackSource, parseAllowedIps } from '../src/app/modules/payments/hubtel.callbackSource';
import { acc } from './helpers/fakePrisma';
import { chooseRefundRoute } from '../src/app/modules/refunds/refund.service';
import { classifyRefundApiResponse } from '../src/app/modules/payments/hubtel.refundApi';
import { estimatedPayoutFeePesewas, getProviderBalances, openBalanceGate } from '../src/app/modules/payments/hubtel.balance';
import {
  classifyTransferResponse,
  confirmProviderTransfers,
  executeProviderTransfer,
  maybeAutoTopUp,
  transferReference,
} from '../src/app/modules/payments/hubtel.transfer';
import {
  checkPayoutWallet,
  executePayoutNameReview,
  payoutNameMatches,
} from '../src/app/modules/wallets/payout.verification';
import { sendDeferredWithdrawals } from '../src/app/modules/wallets/payout.sweep';
import { settingsServices } from '../src/app/modules/settings/settings.service';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const post = axios.post as jest.Mock;
const get = axios.get as jest.Mock;
const setting = getSetting as jest.Mock;

describe('Hubtel ClientReference', () => {
  it('accepts letters and digits within the product limit', () => {
    expect(hubtelReference('BK', 'a'.repeat(24), 'checkout')).toBe(`BK${'a'.repeat(24)}`);
    expect(hubtelReference('WDL', 'f'.repeat(32), 'payout')).toHaveLength(35);
    expect(isHubtelReference('BKTOP0123456789abcdef01234567', 'checkout')).toBe(true);
  });

  it('refuses a hyphen, an empty value and an over-long reference', () => {
    expect(() => hubtelReference('BK-', 'abc', 'checkout')).toThrow(/Invalid Hubtel/);
    expect(() => hubtelReference('', '', 'payout')).toThrow();
    expect(() => hubtelReference('BK', 'a'.repeat(31), 'checkout')).toThrow(); // 33 > 32
    expect(isHubtelReference('W'.repeat(36), 'payout')).toBe(true);
    expect(isHubtelReference('W'.repeat(37), 'payout')).toBe(false);
    expect(isHubtelReference('WDL-0b0e7c7e-1111-2222-3333-444455556666', 'payout')).toBe(false);
  });

  it('gives a refund one fixed Send Money reference', () => {
    const a = refundPayoutReference('refund:b1:manual:t1:1');
    expect(a).toMatch(/^RFD[0-9a-f]{32}$/);
    expect(refundPayoutReference('refund:b1:manual:t1:1')).toBe(a);
    expect(refundPayoutReference('refund:b1:manual:t1:2')).not.toBe(a);
  });
});

describe('hubtelUrl', () => {
  it('reads the environment (default production)', () => {
    expect(hubtelEnv(undefined)).toBe('production');
    expect(hubtelEnv('')).toBe('production');
    expect(hubtelEnv('live')).toBe('production');
    expect(hubtelEnv(' Sandbox ')).toBe('sandbox');
  });

  it('builds production hosts', () => {
    expect(hubtelUrl('payproxyapi', 'items/initiate', 'production')).toBe('https://payproxyapi.hubtel.com/items/initiate');
    expect(hubtelUrl('smp', '/api/merchants/1/send/mobilemoney', 'production')).toBe(
      'https://smp.hubtel.com/api/merchants/1/send/mobilemoney',
    );
    expect(hubtelUrl('smrsc', 'api/merchants/1/transactions/status?clientReference=A1', 'production')).toBe(
      'https://smrsc.hubtel.com/api/merchants/1/transactions/status?clientReference=A1',
    );
    expect(hubtelUrl('api-txnstatus', 'transactions/9/status', 'production')).toBe(
      'https://api-txnstatus.hubtel.com/transactions/9/status',
    );
  });

  it('builds sandbox URLs under the developer portal', () => {
    const base = 'https://developers.hubtel.com/sandbox/v1';
    expect(hubtelUrl('payproxyapi', 'items/initiate', 'sandbox')).toBe(`${base}/payproxyapi/items/initiate`);
    expect(hubtelUrl('smp', 'api/merchants/1/send/mobilemoney', 'sandbox')).toBe(
      `${base}/smp/api/merchants/1/send/mobilemoney`,
    );
    expect(hubtelUrl('smrsc', 'api/merchants/1/transactions/status', 'sandbox')).toBe(
      `${base}/smrsc/api/merchants/1/transactions/status`,
    );
    expect(hubtelUrl('api-txnstatus', 'transactions/9/status', 'sandbox')).toBe(
      `${base}/api-txnstatus/transactions/9/status`,
    );
  });
});

describe('classifyPayoutResponse', () => {
  it('accepted: 0001 / 0000 on a 2xx', () => {
    expect(classifyPayoutResponse(200, { ResponseCode: '0001' })).toBe('accepted');
    expect(classifyPayoutResponse(200, { responseCode: '0000' })).toBe('accepted');
  });

  it('duplicate reference: HTTP 400 4000 "already exists", or 2001 HT-S0001', () => {
    expect(
      classifyPayoutResponse(400, {
        ResponseCode: '4000',
        Message: 'Provided client reference already exists. Please check and try again.',
      }),
    ).toBe('duplicate');
    expect(classifyPayoutResponse(400, { responseCode: '4000', data: 'provided client reference ALREADY EXISTS' })).toBe('duplicate');
    expect(classifyPayoutResponse(200, { ResponseCode: '2001', Message: 'Request denied by rule HT-S0001' })).toBe('duplicate');
  });

  it('a 4000 validation error without that wording is not a duplicate', () => {
    expect(classifyPayoutResponse(400, { ResponseCode: '4000', Message: 'Validation errors', Data: 'Channel is required' })).toBe('rejected');
    expect(classifyPayoutResponse(400, { ResponseCode: '4000', Data: 'Invalid ClientReference' })).toBe('rejected');
    expect(classifyPayoutResponse(400, { ResponseCode: '4000', Message: 'HT-S0001' })).toBe('rejected');
    expect(classifyPayoutResponse(400, { ResponseCode: '2001', Message: 'reference already exists' })).toBe('rejected');
  });

  it('4075 and 3050 keep their own meaning, on any HTTP status', () => {
    expect(classifyPayoutResponse(400, { ResponseCode: '4075' })).toBe('insufficient_balance');
    expect(classifyPayoutResponse(200, { ResponseCode: '4075' })).toBe('insufficient_balance');
    expect(classifyPayoutResponse(400, { ResponseCode: '3050' })).toBe('not_momo');
  });

  it('a clear refusal is rejected', () => {
    expect(classifyPayoutResponse(400, { ResponseCode: '4000', Message: 'Amount is required' })).toBe('rejected');
    expect(classifyPayoutResponse(400, { ResponseCode: '2001', Message: 'Unverifiable MSISDN' })).toBe('rejected');
    expect(classifyPayoutResponse(401, undefined)).toBe('rejected');
    expect(classifyPayoutResponse(403, '<html>Forbidden</html>')).toBe('rejected');
  });

  it('timeout, 5xx, 408/409/429 and 5000 are unknown (status check decides)', () => {
    expect(classifyPayoutResponse(undefined, undefined)).toBe('unknown');
    expect(classifyPayoutResponse(500, {})).toBe('unknown');
    expect(classifyPayoutResponse(503, 'bad gateway')).toBe('unknown');
    expect(classifyPayoutResponse(408, {})).toBe('unknown');
    expect(classifyPayoutResponse(409, {})).toBe('unknown');
    expect(classifyPayoutResponse(429, {})).toBe('unknown');
    expect(classifyPayoutResponse(200, { ResponseCode: '5000' })).toBe('unknown');
  });

  it('payout status ResponseCode is success or 0000', () => {
    expect(payoutStatusResponseOk('success')).toBe(true);
    expect(payoutStatusResponseOk('Success')).toBe(true);
    expect(payoutStatusResponseOk('0000')).toBe(true);
    expect(payoutStatusResponseOk('2001')).toBe(false);
    expect(payoutStatusResponseOk(undefined)).toBe(false);
  });

  it('names only 4075 and 3050 as final payout failure codes', () => {
    expect(payoutFailureCode('4075')).toBe('4075');
    expect(payoutFailureCode(' 3050 ')).toBe('3050');
    expect(payoutFailureCode('2001')).toBeUndefined();
    expect(payoutFailureCode(undefined)).toBeUndefined();
  });
});

describe('payout failure that arrives late (callback after an accepted 0001)', () => {
  const RIDER = '64b7f0c2a1b2c3d4e5f60901';
  const REF = 'WDL0123456789abcdef0123456789abcdef';
  const row = () => T().transaction.find(t => t.reference === REF)!;
  const rbal = (code: string) => db.__balance(acc.rider(RIDER, code)) as number;
  const journals = () => T().ledgerJournal.map(j => j.id).filter(id => id.startsWith('wd:'));
  const alerts = (name: string) =>
    (console.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes(name)).length;
  const status = (transactionStatus: unknown, extra: Record<string, unknown> = {}) =>
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus, ...extra } },
    });

  beforeEach(async () => {
    for (const k of Object.keys(T())) T()[k].length = 0;
    post.mockReset();
    get.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    T().user.push({ id: RIDER, name: 'Kojo', phoneNumber: '0240000000', role: 'rider' });
    await postJournal(db, {
      id: 'seed:earnings',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 10000 },
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 10000 },
      ],
    });
    // A withdrawal Hubtel accepted (0001): pending, GHS 50 held.
    T().transaction.push({
      id: 'wd1', reference: REF, clientReference: REF, type: 'WITHDRAWAL', status: 'pending',
      userId: RIDER, amount: 50, amountPesewas: 5000,
    });
    await holdWithdrawal(db, { riderId: RIDER, transactionId: 'wd1', amountPesewas: 5000 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('4075 by callback: hold reversed once, payout failed, Founders alerted; the sweep changes nothing', async () => {
    status('failed');
    const first = await walletServices.syncWithdrawalOrBonusStatus(REF, { callbackResponseCode: '4075' });
    expect(first).toMatchObject({ status: 'failed', failureCode: '4075' });
    expect(row()).toMatchObject({ status: 'failed', description: expect.stringMatching(/4075/) });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(journals().sort()).toEqual(['wd:wd1:failed', 'wd:wd1:hold']);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(1);

    // The sweep and a repeated callback see the same failure: no second credit.
    await walletServices.syncWithdrawalOrBonusStatus(REF);
    await walletServices.syncWithdrawalOrBonusStatus(REF, { callbackResponseCode: '4075' });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(journals().sort()).toEqual(['wd:wd1:failed', 'wd:wd1:hold']);
    expect(T().ledgerJournal.some(j => j.id === 'wd:wd1:paid')).toBe(false);
  });

  it('3050 named by the status record (sweep, no callback): reversed, no balance alert', async () => {
    status('Failed', { ResponseCode: '3050' });
    await walletServices.syncWithdrawalOrBonusStatus(REF);
    expect(row()).toMatchObject({ status: 'failed', description: expect.stringMatching(/3050/) });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(0);
  });

  it('HUB3: failed with "Insufficient prepaid balance." and no code or callback reads as 4075 (hold back, alert)', async () => {
    status('failed', { Description: 'Insufficient prepaid balance.' });
    const out = await walletServices.syncWithdrawalOrBonusStatus(REF);
    expect(out).toMatchObject({ status: 'failed', failureCode: '4075' });
    expect(row()).toMatchObject({ status: 'failed', description: expect.stringMatching(/4075/) });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(journals().sort()).toEqual(['wd:wd1:failed', 'wd:wd1:hold']);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(1);
  });

  it('HUB3: any other failed description stays a generic failure (no 4075, no balance alert)', async () => {
    status('failed', { Description: 'Insufficient prepaid balance on the recipient side' });
    const out = await walletServices.syncWithdrawalOrBonusStatus(REF);
    expect(out).toMatchObject({ status: 'failed' });
    expect(out.failureCode).toBeUndefined();
    expect(row().status).toBe('failed');
    expect(row().description).not.toMatch(/4075/);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(0);
    // The description never turns a record that is not `failed` into a failure.
    status('processing', { Description: 'Insufficient prepaid balance.' });
    expect((await fetchSendMoneyStatus(REF)).failureCode).toBeUndefined();
  });

  it('a callback code alone never fails a payout: unknown or missing status stays pending', async () => {
    for (const value of ['processing', 'queued', 'reversed', 'declined', '', undefined]) {
      status(value);
      const out = await walletServices.syncWithdrawalOrBonusStatus(REF, { callbackResponseCode: '4075' });
      expect(out.status).not.toBe('failed');
    }
    get.mockResolvedValue({ data: { ResponseCode: '2001', Data: { transactionStatus: 'failed' } } });
    await walletServices.syncWithdrawalOrBonusStatus(REF, { callbackResponseCode: '3050' });

    expect(row().status).toBe('pending');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5000);
    expect(journals()).toEqual(['wd:wd1:hold']);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(0);
    expect(alerts('PAYOUT_FAILURE_CALLBACK_UNCONFIRMED')).toBeGreaterThan(0);
  });

  it('status ResponseCode "0000" settles like "success", exactly once', async () => {
    get.mockResolvedValue({
      data: { ResponseCode: '0000', Data: { ClientReference: REF, transactionStatus: 'Success', TransactionId: 'h1' } },
    });
    await walletServices.syncWithdrawalOrBonusStatus(REF);
    await walletServices.syncWithdrawalOrBonusStatus(REF, { callbackResponseCode: '4075' });
    expect(row().status).toBe('success');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000);
    expect(journals().sort()).toEqual(['wd:wd1:hold', 'wd:wd1:paid']);
  });

  it('a bonus that fails late is only marked failed (no ledger entry)', async () => {
    const BNS = 'BNS0123456789abcdef0123456789abcdef';
    T().transaction.push({
      id: 'b1', reference: BNS, clientReference: BNS, type: 'BONUS', status: 'pending',
      userId: RIDER, amount: 10, amountPesewas: 1000,
    });
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: BNS, transactionStatus: 'failed' } },
    });
    await walletServices.syncWithdrawalOrBonusStatus(BNS, { callbackResponseCode: '4075' });
    expect(T().transaction.find(t => t.id === 'b1')!.status).toBe('failed');
    expect(journals()).toEqual(['wd:wd1:hold']);
    expect(alerts('HUBTEL_DISBURSEMENT_BALANCE_LOW')).toBe(1);
  });
});

describe('callback source list (log only)', () => {
  it('parses the setting and matches IPv4-mapped addresses', () => {
    const allowed = parseAllowedIps('108.129.40.25, 18.202.122.131');
    expect(allowed).toEqual(['108.129.40.25', '18.202.122.131']);
    expect(isListedCallbackSource('::ffff:18.202.122.131', allowed)).toBe(true);
    expect(isListedCallbackSource('10.0.0.1', allowed)).toBe(false);
    expect(isListedCallbackSource('10.0.0.1', parseAllowedIps(''))).toBe(true); // empty = off
  });
});

describe('refund by Send Money (refund.provider = sendMoney)', () => {
  const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
  const BOOKING = '64b7f0c2a1b2c3d4e5f60802';
  const REFUND = `refund:${BOOKING}:auto_unassigned:t1`;
  const REF = refundPayoutReference(REFUND);
  const SETTINGS: Record<string, unknown> = { 'refund.providerCallsEnabled': true, 'refund.provider': 'sendMoney' };
  const cfg = config as Record<string, unknown>;
  const saved = { id: cfg.HUBTEL_API_ID, key: cfg.HUBTEL_API_KEY, prepaid: cfg.HUBTEL_PREPAID_ID };
  const refund = () => T().refund.find(r => r.id === REFUND)!;
  const bal = (id: string) => db.__balance(id) as number;

  beforeEach(async () => {
    for (const k of Object.keys(T())) T()[k].length = 0;
    post.mockReset();
    get.mockReset();
    setting.mockReset();
    setting.mockImplementation(async (key: string) => SETTINGS[key]);
    SETTINGS['refund.providerCallsEnabled'] = true;
    SETTINGS['refund.provider'] = 'sendMoney';
    Object.assign(cfg, { HUBTEL_API_ID: 'id', HUBTEL_API_KEY: 'key', HUBTEL_PREPAID_ID: '2020' });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    T().user.push({ id: CUSTOMER, name: 'Ama', phoneNumber: '0240000101', role: 'user', payoutChannel: null });
    T().booking.push({ id: BOOKING, userId: CUSTOMER, isRefunded: false });
    T().refund.push({
      id: REFUND, bookingId: BOOKING, customerId: CUSTOMER, transactionId: 't1', kind: 'auto_unassigned',
      amountPesewas: 4800, status: 'pending_provider', reason: 'No rider', jobNumber: 'BB-1', providerReference: null,
    });
    // The approved refund sits in refund payable (provider holds the money).
    await postJournal(db, {
      id: 'seed:refund-payable',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 4800 },
        { account: customerAccount(ACCOUNT.refundPayable, CUSTOMER), side: 'CREDIT', amountPesewas: 4800 },
      ],
    });
  });
  afterEach(() => {
    Object.assign(cfg, { HUBTEL_API_ID: saved.id, HUBTEL_API_KEY: saved.key, HUBTEL_PREPAID_ID: saved.prepaid });
    jest.restoreAllMocks();
  });

  it('does nothing while provider calls are off', async () => {
    SETTINGS['refund.providerCallsEnabled'] = false;
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(refund().status).toBe('pending_provider');
  });

  it('sends once with the fixed reference to the account number, and never again', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });

    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(await processProviderQueue()).toEqual({ sent: 0 });

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('https://smp.hubtel.com/api/merchants/2020/send/mobilemoney');
    expect(body).toMatchObject({
      ClientReference: REF,
      RecipientMsisdn: '233240000101',
      Channel: 'mtn-gh',
      Amount: 48,
    });
    expect(body.PrimaryCallbackURL).toMatch(/\/api\/v1\/payments\/refund-callback$/);
    expect(refund()).toMatchObject({ status: 'processing', providerReference: REF });
    // No ledger movement until Hubtel confirms.
    expect(T().ledgerJournal.map(j => j.id)).toEqual(['seed:refund-payable']);
  });

  it('a timeout stays processing and is not resent with any reference', async () => {
    post.mockRejectedValue({ code: 'ECONNABORTED' });
    await processProviderQueue();
    await processProviderQueue();
    expect(post).toHaveBeenCalledTimes(1);
    expect(refund()).toMatchObject({ status: 'processing', providerReference: REF });
  });

  it('a duplicate answer keeps the refund processing (status check decides)', async () => {
    post.mockRejectedValue({ response: { status: 400, data: { ResponseCode: '2001', Message: 'HT-S0001' } } });
    await processProviderQueue();
    expect(refund().status).toBe('processing');
  });

  it('4075 marks it failed for Finance and does not resend', async () => {
    post.mockRejectedValue({ response: { status: 400, data: { ResponseCode: '4075' } } });
    await processProviderQueue();
    await processProviderQueue();
    expect(post).toHaveBeenCalledTimes(1);
    expect(refund().status).toBe('failed');
    expect(refund().failureReason).toMatch(/4075/);
  });

  it('a confirmed payout completes the refund once, with the fee as an expense', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'success', Fees: 0.48 } },
    });

    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });

    expect(get.mock.calls[0][0]).toBe(
      `https://smrsc.hubtel.com/api/merchants/2020/transactions/status?clientReference=${REF}`,
    );
    expect(refund().status).toBe('succeeded');
    expect(T().ledgerJournal.filter(j => j.id === `${REFUND}:paid`)).toHaveLength(1);
    expect(bal(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code))).toBe(0);
    expect(bal(acc.platform(ACCOUNT.providerFeesExpense.code))).toBe(48);
    expect(T().booking[0].isRefunded).toBe(true);
  });

  it('a status reply for another reference, or a non-success code, settles nothing', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValueOnce({
      data: { ResponseCode: 'success', Data: { ClientReference: 'RFDother', transactionStatus: 'success' } },
    });
    get.mockResolvedValueOnce({ data: { ResponseCode: '2001', Data: { transactionStatus: 'success' } } });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
  });

  it('4075 by callback after 0001: failed for Finance, payable kept, never also paid', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'failed' } },
    });

    expect(await confirmProviderRefunds(undefined, REFUND, { callbackResponseCode: '4075' })).toEqual({ completed: 0 });
    expect(refund().status).toBe('failed');
    expect(refund().failureReason).toMatch(/4075/);
    expect(bal(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code))).toBe(4800);

    // Callback and sweep again, and not sent again.
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(T().ledgerJournal.some(j => j.id === `${REFUND}:paid`)).toBe(false);
  });

  it('an unknown payout status keeps the refund processing', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'processing' } },
    });
    expect(await confirmProviderRefunds(undefined, REFUND, { callbackResponseCode: '4075' })).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
  });

  it('a customer without a usable number stays in the queue for Finance', async () => {
    T().user[0].phoneNumber = null;
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(refund().status).toBe('pending_provider');
    expect(momoChannelOfMsisdn('0300000000')).toBeNull();
  });

  // ---- review fixes (2, 5, 7, 8) ----
  const sendThenFail = async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'failed' } } });
    await confirmProviderRefunds();
    expect(refund().status).toBe('failed');
  };
  const paid = (extra: Record<string, unknown> = {}) =>
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'success', ...extra } },
    });
  const paidJournals = () => T().ledgerJournal.filter(j => j.id === `${REFUND}:paid`);
  const actor = { userId: 'fin1', role: 'admin' };

  it('a Send Money refund marked failed that Hubtel pays late becomes succeeded, once', async () => {
    await sendThenFail();
    paid({ Amount: 48 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('succeeded');
    expect(paidJournals()).toHaveLength(1);
    expect(bal(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code))).toBe(0);
  });

  it('a failed refund outside the re-check window, or re-checked as failed, is left alone', async () => {
    await sendThenFail();
    await confirmProviderRefunds(); // still failed at Hubtel: nothing changes
    expect(refund().status).toBe('failed');
    refund().providerSentAt = new Date(Date.now() - 4 * 86_400_000);
    get.mockClear();
    paid();
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(get).not.toHaveBeenCalled();
    expect(refund().status).toBe('failed');
  });

  it('mark-paid is refused when Hubtel paid the RFD reference (the refund completes from the status check)', async () => {
    await sendThenFail();
    paid();
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({
      code: 'REFUND_ALREADY_PAID_BY_PROVIDER',
    });
    expect(refund()).toMatchObject({ status: 'succeeded', providerReference: REF });
    expect(paidJournals()).toHaveLength(1);
  });

  it('mark-paid is refused while the payout is still in progress or cannot be checked', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'processing' } } });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'REFUND_PAYOUT_PENDING' });
    // Sent a moment ago and no record yet: still pending.
    get.mockResolvedValue({ data: { ResponseCode: '2001' } });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'REFUND_PAYOUT_PENDING' });
    get.mockRejectedValue(new Error('timeout'));
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('mark-paid goes through after Hubtel confirms the payout failed', async () => {
    await sendThenFail();
    const out = await refundServices.markPaid(REFUND, 'BANK-1', actor);
    // M2: the Send Money reference is kept; the hand payment has its own field.
    expect(out).toMatchObject({
      status: 'succeeded', providerReference: REF, manualReference: 'BANK-1', handPaidRecheck: true,
    });
    expect(paidJournals()).toHaveLength(1);
    expect(T().auditLog.filter(a => a.action === 'refund.marked_paid')).toHaveLength(1);
  });

  it('M2: a refund never sent keeps the hand reference as its provider reference (no re-check)', async () => {
    const out = await refundServices.markPaid(REFUND, 'BANK-2', actor);
    expect(out).toMatchObject({ status: 'succeeded', providerReference: 'BANK-2', manualReference: 'BANK-2' });
    expect(out.handPaidRecheck).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('M2: Hubtel pays late after a hand payment -> one Finance case and alert, nothing posted', async () => {
    await sendThenFail();
    await refundServices.markPaid(REFUND, 'BANK-1', actor);
    // Still failed at Hubtel: nothing happens, the re-check goes on.
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(0);
    expect(refund().handPaidRecheck).toBe(true);

    paid({ Amount: 48 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(1);
    expect(T().supportCase[0]).toMatchObject({ category: 'payment', priority: 'high', requesterId: null, bookingId: BOOKING });
    expect(T().supportCase[0].subject).toContain(REF);
    expect(T().auditLog.filter(a => a.action === 'refund.paid_twice')).toHaveLength(1);
    expect((console.error as jest.Mock).mock.calls.some(c => String(c[0]).includes('REFUND_PAID_TWICE'))).toBe(true);
    // No second posting, the refund row keeps both references.
    expect(paidJournals()).toHaveLength(1);
    expect(refund()).toMatchObject({ status: 'succeeded', providerReference: REF, manualReference: 'BANK-1', handPaidRecheck: false });

    // Recorded: not re-checked again.
    get.mockClear();
    await confirmProviderRefunds();
    expect(get).not.toHaveBeenCalled();
    expect(T().supportCase).toHaveLength(1);
  });

  it('M2: a hand-paid refund outside the window is not re-checked', async () => {
    await sendThenFail();
    await refundServices.markPaid(REFUND, 'BANK-1', actor);
    refund().completedAt = new Date(Date.now() - 4 * 86_400_000);
    refund().providerSentAt = new Date(Date.now() - 5 * 86_400_000);
    get.mockClear();
    paid();
    await confirmProviderRefunds();
    expect(get).not.toHaveBeenCalled();
    expect(T().supportCase).toHaveLength(0);
  });

  it('M3: a refund the queue claims between the check and the update is refused (409), nothing posted', async () => {
    const original = db.refund.findUnique.bind(db.refund);
    jest.spyOn(db.refund, 'findUnique').mockImplementationOnce(async (args: unknown) => {
      const seen = { ...(await original(args)) };
      // The provider queue claims it right after the check read the row.
      Object.assign(refund(), { status: 'processing', providerReference: REF, providerSentAt: new Date() });
      return seen;
    });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({
      statusCode: 409,
      code: 'REFUND_STATE_CHANGED',
    });
    expect(refund()).toMatchObject({ status: 'processing', providerReference: REF });
    expect(refund().manualReference).toBeUndefined();
    expect(paidJournals()).toHaveLength(0);
  });

  it('M3: a failed refund settled by Hubtel during the check is refused (409), posted once', async () => {
    await sendThenFail();
    get.mockImplementation(async () => {
      // The reconcile cron completes it from a late success meanwhile.
      refund().status = 'succeeded';
      return { data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'failed' } } };
    });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'REFUND_STATE_CHANGED' });
    expect(paidJournals()).toHaveLength(0);
    expect(refund().manualReference).toBeUndefined();
  });

  it('M3: a sent refund without a final status is payable by hand only on an explicit not-found, after 30 minutes', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    refund().providerSentAt = new Date(Date.now() - 45 * 60_000);
    // An error body is not "no record".
    get.mockResolvedValue({ data: { ResponseCode: '2001', Message: 'Something went wrong' } });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'REFUND_PAYOUT_PENDING' });
    get.mockRejectedValue({ response: { status: 500 } });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(refund().status).toBe('processing');
    // HTTP 404 with Hubtel's body: Hubtel has no such transaction.
    get.mockRejectedValue({ response: { status: 404, data: { ResponseCode: '4040', Message: 'Not found' } } });
    expect(await refundServices.markPaid(REFUND, 'BANK-1', actor)).toMatchObject({
      status: 'succeeded', providerReference: REF, manualReference: 'BANK-1', handPaidRecheck: true,
    });
    expect(paidJournals()).toHaveLength(1);
  });

  it('a paid status with another amount completes nothing and alerts', async () => {
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    paid({ Amount: '10.00' });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
    expect((console.error as jest.Mock).mock.calls.some(c => String(c[0]).includes('REFUND_PAYOUT_AMOUNT_MISMATCH'))).toBe(true);
  });

  it('a send that throws before anything leaves returns the refund to the queue', async () => {
    refund().amountPesewas = 4800.5; // the client refuses a non-integer amount before calling Hubtel
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(refund()).toMatchObject({ status: 'pending_provider', providerReference: null });
  });
});

describe('Send Money status record: fee and amount (no float maths)', () => {
  const REF = 'WDL00000000000000000000000000000001';
  const record = (data: Record<string, unknown>) =>
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'success', ...data } } });
  beforeEach(() => {
    get.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads GHS strings and numbers as integer pesewas', async () => {
    record({ Fees: '0.29', Amount: 50 });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ feePesewas: 29, amountPesewas: 5000 });
    record({ Charges: 1.1, Amount: '50.10' });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ feePesewas: 110, amountPesewas: 5010 });
  });

  it('only HTTP 404 is "no such transaction"; an error body is unknown; 5xx and timeouts throw', async () => {
    get.mockRejectedValue({ response: { status: 404, data: { ResponseCode: '4040', Message: 'Not found' } } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'not_found' });
    // A JSON 404 without a ResponseCode (gateway or framework error body) proves nothing.
    get.mockRejectedValue({ response: { status: 404, data: { Message: 'Not found' } } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    get.mockRejectedValue({ response: { status: 404, data: { ResponseCode: '', Message: 'Not found' } } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    // A 404 without Hubtel's JSON body (wrong merchant id, proxy page) proves nothing.
    get.mockRejectedValue({ response: { status: 404, data: '<html>Not Found</html>' } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    get.mockRejectedValue({ response: { status: 404 } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    get.mockResolvedValue({ data: { ResponseCode: '2001', Message: 'Request failed' } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    get.mockResolvedValue({ data: { ResponseCode: 'success' } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { ClientReference: 'WDLother', transactionStatus: 'success' } } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'unknown' });
    record({});
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: 'success', record: 'found' });
    get.mockRejectedValue({ response: { status: 500 } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
    get.mockRejectedValue({ response: { status: 400, data: { ResponseCode: '4000' } } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
    get.mockRejectedValue(new Error('timeout of 30000ms exceeded'));
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
  });

  it('HUB3: HTTP 400 "error" + "did not match any records" is not_found; any other 400 still throws', async () => {
    const noRecord = 'Your status check did not match any records. Please check the reference and try again.';
    get.mockRejectedValue({ response: { status: 400, data: { ResponseCode: 'error', Data: noRecord } } });
    expect(await fetchSendMoneyStatus(REF)).toMatchObject({ status: '', record: 'not_found', feePesewas: 0 });
    // Only one of the two parts: nothing is proved.
    get.mockRejectedValue({ response: { status: 400, data: { ResponseCode: 'error', Data: 'Invalid merchant account' } } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
    get.mockRejectedValue({ response: { status: 400, data: { ResponseCode: '4000', Data: noRecord } } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
    get.mockRejectedValue({ response: { status: 400, data: noRecord } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
    // The same body on another status is not the documented answer.
    get.mockRejectedValue({ response: { status: 500, data: { ResponseCode: 'error', Data: noRecord } } });
    await expect(fetchSendMoneyStatus(REF)).rejects.toBeDefined();
  });

  it('an unreadable value is never rounded: fee 0, amount null (a mismatch)', async () => {
    record({ Fees: 0.1 + 0.2, Amount: '50.123' });
    const out = await fetchSendMoneyStatus(REF);
    expect(out.feePesewas).toBe(0);
    expect(out.amountPesewas).toBeNull();
    record({});
    expect((await fetchSendMoneyStatus(REF)).amountPesewas).toBeUndefined();
  });
});

describe('payout review fixes: late success, stuck withdrawals, release, idempotency', () => {
  const RIDER = '64b7f0c2a1b2c3d4e5f60911';
  const REF = 'WDL1123456789abcdef0123456789abcdef';
  const row = () => T().transaction.find(t => t.reference === REF)!;
  const rbal = (code: string) => db.__balance(acc.rider(RIDER, code)) as number;
  const journals = () => T().ledgerJournal.map(j => j.id).filter(id => id.startsWith('wd:')).sort();
  const alerts = (name: string) =>
    (console.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes(name)).length;
  const status = (transactionStatus: unknown, extra: Record<string, unknown> = {}) =>
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus, ...extra } },
    });
  // Explicit "no such transaction": HTTP 404.
  const noRecord = () => get.mockRejectedValue({ response: { status: 404, data: { ResponseCode: '4040', Message: 'Not found' } } });
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
  const request = (over: Record<string, unknown> = {}) =>
    ({
      id: 'ap1', type: 'payout.release', payload: { clientReference: REF }, amountPesewas: 5000, currency: 'GHS',
      entityType: 'transaction', entityId: 'wd1', makerId: 'maker1', checkerId: 'checker1', ...over,
    }) as never;
  const checker = { userId: 'checker1', role: 'admin' };

  beforeEach(async () => {
    for (const k of Object.keys(T())) T()[k].length = 0;
    post.mockReset();
    get.mockReset();
    setting.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    T().user.push({ id: RIDER, name: 'Kojo', phoneNumber: '0240000000', role: 'rider' });
    await postJournal(db, {
      id: 'seed:earnings',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 10000 },
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 10000 },
      ],
    });
    T().transaction.push({
      id: 'wd1', reference: REF, clientReference: REF, type: 'WITHDRAWAL', status: 'pending',
      userId: RIDER, amount: 50, amountPesewas: 5000, createdAt: minutesAgo(60), payoutSentAt: minutesAgo(60),
    });
    await holdWithdrawal(db, { riderId: RIDER, transactionId: 'wd1', amountPesewas: 5000 });
  });
  afterEach(() => jest.restoreAllMocks());

  // ---- 1: late success after a reversal ----
  it('the sweep re-checks a failed withdrawal: a late success takes the earnings again, with the fee', async () => {
    await reverseWithdrawal(REF, 'reported failed');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    status('success', { Fees: '0.50', Amount: '50.00', TransactionId: 'h9' });

    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 1 });
    expect(row()).toMatchObject({ status: 'success', hubtelId: 'h9' });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000);
    expect(db.__balance(acc.platform(ACCOUNT.providerFeesExpense.code))).toBe(50);
    expect(journals()).toEqual(['wd:wd1:failed', 'wd:wd1:hold', 'wd:wd1:paid-after-failure']);

    // Already settled: a repeat answers success and posts nothing.
    expect(await walletServices.syncWithdrawalOrBonusStatus(REF)).toMatchObject({ success: true, status: 'success' });
    expect(journals()).toHaveLength(3);
  });

  it('a late success that cannot be taken back opens one Finance case (durable), not only a log', async () => {
    await reverseWithdrawal(REF, 'reported failed');
    // The rider has used the returned earnings.
    await postJournal(db, {
      id: 'seed:spent',
      kind: 'withdrawal_paid',
      actor: { type: 'system' },
      legs: [
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'DEBIT', amountPesewas: 10000 },
        { account: platformAccount(ACCOUNT.providerCollection), side: 'CREDIT', amountPesewas: 10000 },
      ],
    });
    status('success');

    await runPayoutStatusSweep();
    await runPayoutStatusSweep();

    expect(row().status).toBe('failed');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(0);
    expect(journals()).toEqual(['wd:wd1:failed', 'wd:wd1:hold']);
    expect(T().supportCase).toHaveLength(1);
    expect(T().supportCase[0]).toMatchObject({ category: 'payment', priority: 'high', requesterId: null });
    expect(T().supportCase[0].subject).toContain(REF);
    const audits = T().auditLog.filter(a => a.action === 'wallet.payout.unrecovered');
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toMatchObject({ clientReference: REF, amountPesewas: 5000, riderId: RIDER });
  });

  it('a failed withdrawal older than the window is not re-checked', async () => {
    await reverseWithdrawal(REF, 'reported failed');
    row().createdAt = new Date(Date.now() - 5 * 86_400_000);
    row().failedAt = new Date(Date.now() - 4 * 86_400_000);
    status('success');
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 0 });
    expect(get).not.toHaveBeenCalled();
    expect(row().status).toBe('failed');
  });

  it('M1: the window counts from failedAt, not from the request (old rows fall back to createdAt)', async () => {
    // Requested 5 days ago, released / failed only now.
    row().createdAt = new Date(Date.now() - 5 * 86_400_000);
    await reverseWithdrawal(REF, 'released');
    expect(row().failedAt).toBeInstanceOf(Date);
    status('failed');
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 1 });

    // A row from before the field existed: createdAt decides.
    delete row().failedAt;
    get.mockClear();
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 0 });
    expect(get).not.toHaveBeenCalled();
    row().createdAt = new Date(Date.now() - 86_400_000);
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 1 });
  });

  it('M1: a bonus failed by the status check gets failedAt too', async () => {
    Object.assign(row(), { type: 'BONUS' });
    status('failed');
    await walletServices.syncWithdrawalOrBonusStatus(REF);
    expect(row()).toMatchObject({ status: 'failed' });
    expect(row().failedAt).toBeInstanceOf(Date);
  });

  it('M4: a transient error on the late re-deduct opens no case; the next check takes the earnings', async () => {
    await reverseWithdrawal(REF, 'reported failed');
    status('success');
    jest.spyOn(moneyPostings, 'lateWithdrawalSuccess').mockRejectedValueOnce(new Error('database unavailable'));
    expect(await walletServices.syncWithdrawalOrBonusStatus(REF)).toMatchObject({ success: false, retry: true });
    expect(T().supportCase).toHaveLength(0);
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.unrecovered')).toHaveLength(0);

    expect(await runPayoutStatusSweep()).toMatchObject({ checkedFailed: 1 });
    expect(row().status).toBe('success');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000);
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.recovered')).toHaveLength(0);
  });

  it('M4: a later successful re-deduct notes the open Finance case, so it is not recovered twice', async () => {
    const { addEvent } = jest.requireMock('../src/app/modules/supportCases/supportCase.service');
    await reverseWithdrawal(REF, 'reported failed');
    await postJournal(db, {
      id: 'seed:spent',
      kind: 'withdrawal_paid',
      actor: { type: 'system' },
      legs: [
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'DEBIT', amountPesewas: 10000 },
        { account: platformAccount(ACCOUNT.providerCollection), side: 'CREDIT', amountPesewas: 10000 },
      ],
    });
    status('success');
    await runPayoutStatusSweep();
    expect(T().supportCase).toHaveLength(1);
    expect(row().status).toBe('failed');

    // The rider earns again; the next sweep takes the amount back.
    await postJournal(db, {
      id: 'seed:earned-again',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 6000 },
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 6000 },
      ],
    });
    (addEvent as jest.Mock).mockClear();
    await runPayoutStatusSweep();
    expect(row().status).toBe('success');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(1000);
    expect(T().supportCase).toHaveLength(1);
    const notes = (addEvent as jest.Mock).mock.calls.filter(c => c[1] === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toBe(T().supportCase[0].id);
    expect(String(notes[0][3])).toContain('Do not recover it again');
    const recovered = T().auditLog.filter(a => a.action === 'wallet.payout.recovered');
    expect(recovered).toHaveLength(1);
    expect(recovered[0].after).toMatchObject({ clientReference: REF, amountPesewas: 5000 });
  });

  // ---- 7: amount mismatch ----
  it('a paid status with another amount settles nothing and alerts', async () => {
    status('success', { Amount: '49.99' });
    expect(await walletServices.syncWithdrawalOrBonusStatus(REF)).toMatchObject({ success: false, status: 'amount_mismatch' });
    expect(row().status).toBe('pending');
    expect(journals()).toEqual(['wd:wd1:hold']);
    expect(alerts('PAYOUT_AMOUNT_MISMATCH')).toBe(1);
  });

  // ---- 3: stuck pending ----
  it('a withdrawal pending past the alert age without a final status raises the stuck alert', async () => {
    noRecord();
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedPending: 1, stuckAlerts: 1 });
    expect(alerts('PAYOUT_STUCK_PENDING')).toBe(1);
    expect(row().status).toBe('pending');

    row().createdAt = minutesAgo(15); // checked, but younger than payout.stuckAlertMinutes (30)
    expect(await runPayoutStatusSweep()).toMatchObject({ checkedPending: 1, stuckAlerts: 0 });
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5000);
  });

  it('release: no record at Hubtel -> the hold goes back once, with an audit row', async () => {
    noRecord();
    expect(await executePayoutRelease({ request: request(), actor: checker })).toMatchObject({ released: true });
    expect(row().status).toBe('failed');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(journals()).toEqual(['wd:wd1:failed', 'wd:wd1:hold']);
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.released')).toHaveLength(1);
    // The release journal names the approving admin; the window starts now.
    expect(T().ledgerJournal.find(j => j.id === 'wd:wd1:failed')).toMatchObject({ actorType: 'staff', actorId: 'checker1' });
    expect(row().failedAt).toBeInstanceOf(Date);

    // Re-run of the same approval (crash recovery): nothing more.
    expect(await executePayoutRelease({ request: request(), actor: checker })).toEqual({ released: false, status: 'failed' });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    expect(journals()).toHaveLength(2);
  });

  it('release is refused for the maker, a wrong amount, a young withdrawal, or a payout still in progress', async () => {
    noRecord();
    await expect(
      executePayoutRelease({ request: request(), actor: { userId: 'maker1', role: 'admin' } }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(executePayoutRelease({ request: request({ amountPesewas: 4000 }), actor: checker })).rejects.toMatchObject({
      statusCode: 409,
    });
    status('processing');
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({
      code: 'PAYOUT_STILL_PROCESSING',
    });
    get.mockRejectedValue(new Error('timeout'));
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    row().createdAt = minutesAgo(5);
    noRecord();
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({
      code: 'PAYOUT_NOT_STUCK_YET',
    });
    expect(row().status).toBe('pending');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5000);
    expect(journals()).toEqual(['wd:wd1:hold']);
  });

  it('HUB3 review: release counts from the send, not from the request; no send time releases nothing', async () => {
    // Asked an hour ago, queued, sent by the queue 2 minutes ago: Hubtel may
    // not list it yet, so its "no such transaction" must not give the hold back.
    noRecord();
    row().payoutSentAt = minutesAgo(2);
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYOUT_NOT_STUCK_YET',
    });
    // No send time on the row (older row, or a queue claim without a send).
    row().payoutSentAt = null;
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYOUT_SEND_TIME_UNKNOWN',
    });
    expect(get).not.toHaveBeenCalled(); // refused before Hubtel is asked
    expect(row().status).toBe('pending');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5000);
    expect(journals()).toEqual(['wd:wd1:hold']);
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.released')).toHaveLength(0);

    // Sent long enough ago: the explicit not-found releases it.
    row().payoutSentAt = minutesAgo(45);
    expect(await executePayoutRelease({ request: request(), actor: checker })).toMatchObject({ released: true });
  });

  it('release needs an explicit not-found: an error body, an empty record or a 5xx releases nothing', async () => {
    for (const data of [{ ResponseCode: '2001' }, { ResponseCode: 'success' }, { ResponseCode: '4000', Message: 'Invalid' }]) {
      get.mockResolvedValue({ data });
      await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYOUT_STATUS_UNKNOWN',
      });
    }
    get.mockRejectedValue({ response: { status: 404, data: '<html>Not Found</html>' } });
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({ code: 'PAYOUT_STATUS_UNKNOWN' });
    get.mockRejectedValue({ response: { status: 503 } });
    await expect(executePayoutRelease({ request: request(), actor: checker })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(row().status).toBe('pending');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5000);
    expect(journals()).toEqual(['wd:wd1:hold']);
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.released')).toHaveLength(0);
  });

  it('release never gives the hold back when the fresh check shows Hubtel paid: it settles instead', async () => {
    status('success');
    expect(await executePayoutRelease({ request: request(), actor: checker })).toMatchObject({
      released: false,
      settledByStatusCheck: true,
      status: 'success',
    });
    expect(row().status).toBe('success');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000);
    expect(journals()).toEqual(['wd:wd1:hold', 'wd:wd1:paid']);
  });

  // ---- 8: Idempotency-Key reuse ----
  it('the same Idempotency-Key with another amount is refused with 409', async () => {
    const keyRef = hubtelReference(
      'WDL',
      crypto.createHash('sha256').update(`${RIDER}:key-1`).digest('hex').slice(0, 32),
      'payout',
    );
    T().transaction.push({
      id: 'wd2', reference: keyRef, clientReference: keyRef, type: 'WITHDRAWAL', status: 'pending',
      userId: RIDER, amount: 50, amountPesewas: 5000, createdAt: new Date(),
    });
    await expect(walletServices.requestRiderWithdrawal(RIDER, 60, 'mtn-gh', 'key-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'key-1')).toMatchObject({
      clientReference: keyRef,
      duplicate: true,
    });
    expect(post).not.toHaveBeenCalled();
  });
});

// ==== P1-MON-HUB2 (CD-117): Refund API, balance pre-check, transfer, wallet name lookup ====
const hub2 = () => {
  const cfg = config as Record<string, unknown>;
  const saved = { id: cfg.HUBTEL_API_ID, key: cfg.HUBTEL_API_KEY, prepaid: cfg.HUBTEL_PREPAID_ID, pos: cfg.HUBTEL_POS_ID };
  const S: Record<string, unknown> = {};
  const reset = () => {
    for (const k of Object.keys(T())) T()[k].length = 0;
    for (const k of Object.keys(S)) delete S[k];
    S['payout.feeMode'] = 'on_top'; // P1-MON-HUB6: the balance gate reads the mode itself
    post.mockReset();
    get.mockReset();
    setting.mockReset();
    setting.mockImplementation(async (key: string) => S[key]);
    Object.assign(cfg, { HUBTEL_API_ID: 'id', HUBTEL_API_KEY: 'key', HUBTEL_PREPAID_ID: '2020', HUBTEL_POS_ID: '1010' });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  };
  const restore = () => {
    Object.assign(cfg, { HUBTEL_API_ID: saved.id, HUBTEL_API_KEY: saved.key, HUBTEL_PREPAID_ID: saved.prepaid, HUBTEL_POS_ID: saved.pos });
    jest.restoreAllMocks();
  };
  /** Routes axios.get by Hubtel host; an unrouted URL rejects (a 500). */
  const routeGet = (routes: Record<string, () => unknown>) =>
    get.mockImplementation(async (url: string) => {
      for (const [part, answer] of Object.entries(routes)) {
        if (url.includes(part)) return answer();
      }
      throw { response: { status: 500 } };
    });
  const urls = (mock: jest.Mock, part: string) => mock.mock.calls.filter(c => String(c[0]).includes(part)).length;
  return { S, reset, restore, routeGet, urls };
};

describe('HUB2 hubtelUrl: refund-api, trnf, rnv', () => {
  it('builds production and sandbox URLs with the same rule', () => {
    expect(hubtelUrl('refund-api', 'refund/1/order/abc', 'production')).toBe('https://refund-api.hubtel.com/refund/1/order/abc');
    expect(hubtelUrl('trnf', 'api/inter-transfers/prepaid/2', 'production')).toBe('https://trnf.hubtel.com/api/inter-transfers/prepaid/2');
    expect(hubtelUrl('rnv', 'v2/merchantaccount/merchants/1/mobilemoney/verify', 'production')).toBe(
      'https://rnv.hubtel.com/v2/merchantaccount/merchants/1/mobilemoney/verify',
    );
    const base = 'https://developers.hubtel.com/sandbox/v1';
    expect(hubtelUrl('refund-api', 'refund/1/order/abc', 'sandbox')).toBe(`${base}/refund-api/refund/1/order/abc`);
    expect(hubtelUrl('trnf', 'api/inter-transfers/1', 'sandbox')).toBe(`${base}/trnf/api/inter-transfers/1`);
    expect(hubtelUrl('rnv', 'v2/x', 'sandbox')).toBe(`${base}/rnv/v2/x`);
  });
});

describe('HUB2 Refund API answers and route choice', () => {
  it('maps every documented code', () => {
    expect(classifyRefundApiResponse(202, { responseCode: '0001' })).toBe('pending');
    expect(classifyRefundApiResponse(200, { responseCode: '0001' })).toBe('pending');
    expect(classifyRefundApiResponse(423, { responseCode: '4515' })).toBe('already_processing');
    expect(classifyRefundApiResponse(404, { responseCode: '3000', data: null })).toBe('not_found');
    // Review fix: 4000 is "under GHS 1" only when the amount or the message says so.
    expect(classifyRefundApiResponse(404, { responseCode: '4000' })).toBe('rejected');
    expect(classifyRefundApiResponse(400, { responseCode: '4000', message: 'Callback url is invalid' }, 4800)).toBe('rejected');
    expect(classifyRefundApiResponse(404, { responseCode: '4000' }, 99)).toBe('too_small');
    expect(classifyRefundApiResponse(404, { responseCode: '4000', message: 'Order amount is less than GHS 1.00' }, 4800)).toBe('too_small');
    expect(classifyRefundApiResponse(404, { responseCode: '4000', message: 'Amount must be at least 1 cedi' })).toBe('too_small');
    expect(classifyRefundApiResponse(404, { responseCode: '4509' })).toBe('not_eligible');
    // HUB3 (sandbox): 4040 = no completed payment with that id; 4000 with a zero upper bound = nothing left.
    expect(classifyRefundApiResponse(404, { message: 'No completed payment with transaction ID abc.', responseCode: '4040' }, 4800)).toBe('not_found');
    expect(classifyRefundApiResponse(400, { message: 'Refund amount must be between 0.01 and 0.', responseCode: '4000' }, 4800)).toBe('nothing_left');
    expect(classifyRefundApiResponse(400, { message: 'Refund amount must be between 0.01 and 0.00', responseCode: '4000' }, 4800)).toBe('nothing_left');
    expect(classifyRefundApiResponse(400, { message: 'Refund amount must be between 0.01 and 48.00', responseCode: '4000' }, 4800)).toBe('rejected');
    expect(classifyRefundApiResponse(400, { message: 'Refund amount must be between 0.01 and 0.5', responseCode: '4000' }, 4800)).toBe('rejected');
    expect(classifyRefundApiResponse(403, { responseCode: '4030' })).toBe('rejected');
    expect(classifyRefundApiResponse(401, {})).toBe('rejected');
    expect(classifyRefundApiResponse(undefined, undefined)).toBe('unknown');
    expect(classifyRefundApiResponse(503, '<html>')).toBe('unknown');
    expect(classifyRefundApiResponse(200, {})).toBe('unknown');
  });

  it('chooses the Refund API only for a full, recent, mobile money payment of at least GHS 1', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const txn = {
      id: 't1', clientReference: 'BKa', amountPesewas: 4800, checkoutId: 'c'.repeat(32), hubtelId: 'd'.repeat(32),
      providerPaymentMethod: 'mobilemoney', createdAt: new Date('2026-11-20T00:00:00Z'),
    };
    const o = { provider: 'refundApi', orderIdSource: 'checkoutId', maxAgeDays: 45, now };
    expect(chooseRefundRoute({ amountPesewas: 4800 }, txn, o)).toEqual({ route: 'refundApi', reason: 'eligible', orderId: 'c'.repeat(32) });
    expect(chooseRefundRoute({ amountPesewas: 4800 }, txn, { ...o, orderIdSource: 'transactionId' }).orderId).toBe('d'.repeat(32));
    // Method not stored yet: Hubtel decides (4509 -> fallback).
    expect(chooseRefundRoute({ amountPesewas: 4800 }, { ...txn, providerPaymentMethod: null }, o).route).toBe('refundApi');
    const via = (r: Parameters<typeof chooseRefundRoute>[0], t: typeof txn | null, opts = o) => chooseRefundRoute(r, t, opts);
    expect(via({ amountPesewas: 4800 }, txn, { ...o, provider: 'sendMoney' })).toMatchObject({ route: 'sendMoney', reason: 'provider_setting' });
    expect(via({ amountPesewas: 2000 }, txn)).toMatchObject({ route: 'sendMoney', reason: 'partial' });
    expect(via({ amountPesewas: 4800 }, { ...txn, providerPaymentMethod: 'card' })).toMatchObject({ reason: 'not_mobile_money' });
    expect(via({ amountPesewas: 4800 }, { ...txn, createdAt: new Date('2026-10-01T00:00:00Z') })).toMatchObject({ reason: 'too_old' });
    expect(via({ amountPesewas: 50 }, { ...txn, amountPesewas: 50 })).toMatchObject({ reason: 'under_minimum' });
    expect(via({ amountPesewas: 4800 }, { ...txn, checkoutId: null as never })).toMatchObject({ reason: 'no_order_id' });
    expect(via({ amountPesewas: 4800, providerRoute: 'sendMoney' }, txn)).toMatchObject({ reason: 'refund_api_refused' });
    expect(via({ amountPesewas: 4800 }, null)).toMatchObject({ reason: 'no_payment' });
  });
});

describe('HUB2 refund queue: Refund API with Send Money fallback', () => {
  const h = hub2();
  const CUSTOMER = '64b7f0c2a1b2c3d4e5f60a01';
  const BOOKING = '64b7f0c2a1b2c3d4e5f60a02';
  const REFUND = `refund:${BOOKING}:auto_unassigned:t1`;
  const ORDER = 'c'.repeat(32);
  const CHECKOUT = 'e'.repeat(32);
  const refund = () => T().refund.find(r => r.id === REFUND)!;

  beforeEach(async () => {
    h.reset();
    Object.assign(h.S, { 'refund.providerCallsEnabled': true, 'refund.provider': 'refundApi' });
    T().user.push({ id: CUSTOMER, name: 'Ama', phoneNumber: '0240000101', role: 'user', payoutChannel: null });
    T().booking.push({ id: BOOKING, userId: CUSTOMER, isRefunded: false });
    T().transaction.push({
      id: 't1', reference: 'BKpay1', clientReference: 'BKpay1', type: 'RIDE_PAYMENT', status: 'success', userId: CUSTOMER,
      bookingId: BOOKING, amount: 48, amountPesewas: 4800, checkoutId: CHECKOUT, hubtelId: ORDER,
      providerPaymentMethod: 'mobilemoney', createdAt: new Date(),
    });
    T().refund.push({
      id: REFUND, bookingId: BOOKING, customerId: CUSTOMER, transactionId: 't1', kind: 'auto_unassigned',
      amountPesewas: 4800, status: 'pending_provider', reason: 'No rider', jobNumber: 'BB-1', providerReference: null,
      createdAt: new Date(),
    });
    await postJournal(db, {
      id: 'seed:refund-payable',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 4800 },
        { account: customerAccount(ACCOUNT.refundPayable, CUSTOMER), side: 'CREDIT', amountPesewas: 4800 },
      ],
    });
  });
  afterEach(() => h.restore());

  it('asks the Refund API once; completion only when the payment status reads Refunded', async () => {
    post.mockResolvedValue({ status: 202, data: { responseCode: '0001', data: { orderId: ORDER } } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(String(post.mock.calls[0][0])).toBe(`https://refund-api.hubtel.com/refund/1010/order/${ORDER}`);
    expect(post.mock.calls[0][1]).toEqual({ callbackUrl: expect.stringContaining('/api/v1/payments/refund-callback') });
    expect(refund()).toMatchObject({ status: 'processing', providerReference: ORDER, providerRoute: 'refundApi' });

    // Never asked for again.
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).toHaveBeenCalledTimes(1);

    // Still Paid: nothing completes.
    h.routeGet({ 'api-txnstatus': () => ({ data: { data: { status: 'Paid' } } }) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');

    h.routeGet({ 'api-txnstatus': () => ({ data: { data: { status: 'Refunded' } } }) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(refund().status).toBe('succeeded');
    expect(db.__balance(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code))).toBe(0);
  });

  it('4515 (already processing) and a timeout stay processing and are never sent again', async () => {
    post.mockRejectedValueOnce({ response: { status: 423, data: { responseCode: '4515' } } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'refundApi' });
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('4509 with the payment still Paid falls back to Send Money with the fixed RFD reference', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '4509', data: null } } });
    h.routeGet({ 'api-txnstatus': () => ({ data: { data: { status: 'Paid' } } }) });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(refund()).toMatchObject({ status: 'pending_provider', providerRoute: 'sendMoney', providerReference: null });

    post.mockResolvedValueOnce({ status: 200, data: { ResponseCode: '0001' } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(String(post.mock.calls[1][0])).toContain('smp.hubtel.com');
    expect(post.mock.calls[1][1]).toMatchObject({ ClientReference: refundPayoutReference(REFUND), Amount: 48 });
    expect(refund()).toMatchObject({ status: 'processing', providerReference: refundPayoutReference(REFUND) });
    expect(h.urls(post, 'refund-api')).toBe(1);
  });

  it('4509 with the payment already Refunded is never paid a second time', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '4509' } } });
    h.routeGet({ 'api-txnstatus': () => ({ data: { data: { status: 'Refunded' } } }) });
    await processProviderQueue();
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'refundApi' });
    await processProviderQueue();
    expect(post).toHaveBeenCalledTimes(1);
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
  });

  it('4509 without a readable payment status, and 3000, go to Finance (failed), not to Send Money', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '4509' } } });
    get.mockRejectedValue({ response: { status: 500 } });
    await processProviderQueue();
    expect(refund().status).toBe('failed');

    refund().status = 'pending_provider';
    refund().providerReference = null;
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '3000', data: null } } });
    await processProviderQueue();
    expect(refund()).toMatchObject({ status: 'failed' });
    expect(refund().failureReason).toMatch(/3000/);
    expect(h.urls(post, 'smp')).toBe(0);
  });

  // ---- review fixes ----
  const actor = { userId: 'fin1', role: 'admin' };
  const paidJournals = () => T().ledgerJournal.filter(j => j.id === `${REFUND}:paid`);
  const payment = (status: string | null, amount?: number | string) => () => ({
    data: { data: status === null ? null : { status, ...(amount === undefined ? {} : { amount }) } },
  });
  const askApi = async () => {
    post.mockResolvedValueOnce({ status: 202, data: { responseCode: '0001' } });
    await processProviderQueue();
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'refundApi', refundApiOrderId: ORDER });
  };

  it('mark-paid on a Refund API refund Hubtel already carried out: completed from the status check, hand payment refused', async () => {
    await askApi();
    h.routeGet({ 'api-txnstatus': payment('Refunded', 48) });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({
      statusCode: 409, code: 'REFUND_ALREADY_PAID_BY_PROVIDER',
    });
    expect(refund()).toMatchObject({ status: 'succeeded', providerReference: ORDER });
    expect(refund().manualReference).toBeUndefined();
    expect(paidJournals()).toHaveLength(1);
    expect(T().auditLog.filter(a => a.action === 'refund.marked_paid')).toHaveLength(0);
  });

  it('mark-paid on a Refund API refund still in progress, or that cannot be checked, is refused', async () => {
    await askApi();
    h.routeGet({ 'api-txnstatus': payment('Paid') });
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_PAYOUT_PENDING' });
    get.mockRejectedValue(new Error('timeout'));
    await expect(refundServices.markPaid(REFUND, 'BANK-1', actor)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('mark-paid on a failed Refund API refund: only while the payment still reads Paid; the order id is kept and a late Refunded opens a case', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '3000', data: null } } });
    await processProviderQueue();
    expect(refund()).toMatchObject({ status: 'failed', providerReference: ORDER, providerRoute: 'refundApi' });

    // No clear answer: refused.
    h.routeGet({ 'api-txnstatus': payment(null) });
    await expect(refundServices.markPaid(REFUND, 'BANK-9', actor)).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_PAYOUT_PENDING' });
    expect(refund().status).toBe('failed');

    h.routeGet({ 'api-txnstatus': payment('Paid') });
    const out = await refundServices.markPaid(REFUND, 'BANK-9', actor);
    expect(out).toMatchObject({ status: 'succeeded', providerReference: ORDER, manualReference: 'BANK-9', refundApiRecheck: true });
    expect(paidJournals()).toHaveLength(1);

    // Still Paid: nothing. Then Hubtel refunds the payment after all.
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(0);
    h.routeGet({ 'api-txnstatus': payment('Refunded', 48) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(1);
    expect(T().supportCase[0].subject).toContain(ORDER);
    expect(T().auditLog.filter(a => a.action === 'refund.paid_twice')).toHaveLength(1);
    expect((console.error as jest.Mock).mock.calls.some(c => String(c[0]).includes('REFUND_PAID_TWICE'))).toBe(true);
    expect(paidJournals()).toHaveLength(1);
    expect(refund()).toMatchObject({ status: 'succeeded', refundApiRecheck: false, manualReference: 'BANK-9' });
    await confirmProviderRefunds();
    expect(T().supportCase).toHaveLength(1);
  });

  it('a failed Refund API refund that Hubtel carries out late completes once (never also payable by hand)', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '3000', data: null } } });
    await processProviderQueue();
    h.routeGet({ 'api-txnstatus': payment('Refunded', '48.00') });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('succeeded');
    expect(paidJournals()).toHaveLength(1);
  });

  it('4509 -> Send Money pays -> the payment later reads Refunded: one Finance case, nothing posted twice', async () => {
    post.mockRejectedValueOnce({ response: { status: 404, data: { responseCode: '4509' } } });
    h.routeGet({ 'api-txnstatus': payment('Paid') });
    await processProviderQueue();
    // The order id stays on the row after the fallback.
    expect(refund()).toMatchObject({ status: 'pending_provider', providerRoute: 'sendMoney', refundApiOrderId: ORDER });
    post.mockResolvedValueOnce({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    const RFD = refundPayoutReference(REFUND);
    const sendMoneyPaid = () => ({ data: { ResponseCode: 'success', Data: { ClientReference: RFD, transactionStatus: 'success', Amount: 48 } } });
    h.routeGet({ 'api-txnstatus': payment('Paid'), '': sendMoneyPaid });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(refund()).toMatchObject({ status: 'succeeded', providerReference: RFD, refundApiRecheck: true });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(0);

    h.routeGet({ 'api-txnstatus': payment('Refunded', 48), '': sendMoneyPaid });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(T().supportCase).toHaveLength(1);
    expect(T().supportCase[0]).toMatchObject({ category: 'payment', priority: 'high', bookingId: BOOKING });
    expect(T().auditLog.filter(a => a.action === 'refund.paid_twice')).toHaveLength(1);
    expect(paidJournals()).toHaveLength(1);
    expect(refund().refundApiRecheck).toBe(false);
  });

  it('a 4000 that does not say "under GHS 1" goes to Finance, never to Send Money', async () => {
    post.mockRejectedValueOnce({ response: { status: 400, data: { responseCode: '4000', message: 'Callback url is invalid' } } });
    h.routeGet({ 'api-txnstatus': payment('Paid') });
    await processProviderQueue();
    expect(refund()).toMatchObject({ status: 'failed', providerRoute: 'refundApi', providerReference: ORDER });
    await processProviderQueue();
    expect(h.urls(post, 'smp')).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('Refund API completion: an amount Hubtel names that is not the refund amount completes nothing and alerts', async () => {
    await askApi();
    h.routeGet({ 'api-txnstatus': payment('Refunded', 40) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
    expect((console.error as jest.Mock).mock.calls.some(c => String(c[0]).includes('REFUND_PAYOUT_AMOUNT_MISMATCH'))).toBe(true);
    // Same for an unreadable amount (never rounded).
    h.routeGet({ 'api-txnstatus': payment('Refunded', '48.001') });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    h.routeGet({ 'api-txnstatus': payment('Refunded', '48.00') });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(paidJournals()).toHaveLength(1);
  });

  // ---- P1-MON-HUB3 (sandbox run 2026-12-01) ----
  const payTxn = () => T().transaction.find(t => t.id === 't1')!;

  it('HUB3: the order id is the stored transactionId by default, never the checkoutId', async () => {
    post.mockResolvedValue({ status: 200, data: { responseCode: '0001', message: 'Transaction pending' } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(String(post.mock.calls[0][0])).toBe(`https://refund-api.hubtel.com/refund/1010/order/${ORDER}`);
    expect(refund()).toMatchObject({ status: 'processing', providerReference: ORDER, refundApiOrderId: ORDER });
    expect(get).not.toHaveBeenCalled();
  });

  it('HUB3: a transactionId that is not stored is read from the collection status check before the call', async () => {
    const TXID = 'f'.repeat(32);
    delete payTxn().hubtelId;
    h.routeGet({
      'api-txnstatus': () => ({ data: { data: { status: 'Paid', clientReference: 'BKpay1', amount: 48, transactionId: TXID } } }),
    });
    post.mockResolvedValue({ status: 200, data: { responseCode: '0001' } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(String(post.mock.calls[0][0])).toBe(`https://refund-api.hubtel.com/refund/1010/order/${TXID}`);
    expect(payTxn().hubtelId).toBe(TXID);
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'refundApi', refundApiOrderId: TXID });
  });

  it('HUB3 review: a loaded transactionId is used only from a Paid answer with our reference and our amount', async () => {
    const TXID = 'f'.repeat(32);
    const answer = (over: Record<string, unknown>) =>
      h.routeGet({
        'api-txnstatus': () => ({
          data: { data: { status: 'Paid', clientReference: 'BKpay1', amount: 48, transactionId: TXID, ...over } },
        }),
      });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    delete payTxn().hubtelId;
    for (const over of [
      { status: 'Unpaid' },
      { status: 'Refunded' },
      { clientReference: 'BKother' },
      { clientReference: undefined },
      { amount: 47.99 },
      { amount: undefined },
      { amount: '48.001' },
    ]) {
      answer(over);
      await processProviderQueue();
      expect(payTxn().hubtelId).toBeUndefined();
      expect(h.urls(post, 'refund-api')).toBe(0);
      expect(refund().refundApiOrderId).toBeUndefined();
      // Back to the queue for the next answer (the Send Money route took it).
      Object.assign(refund(), { status: 'pending_provider', providerReference: null, providerRoute: null });
    }
    expect(post.mock.calls.some(c => String(c[0]).includes(TXID) || String(c[0]).includes(CHECKOUT))).toBe(false);

    // A stored hubtelId that is not a usable order id is never replaced.
    payTxn().hubtelId = 'old id';
    answer({});
    await processProviderQueue();
    expect(payTxn().hubtelId).toBe('old id');
    expect(h.urls(post, 'refund-api')).toBe(0);
  });

  it('HUB3: no transactionId -> the checkoutId is never sent; an unreachable status check leaves the refund queued', async () => {
    delete payTxn().hubtelId;
    get.mockRejectedValue(new Error('timeout'));
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(refund()).toMatchObject({ status: 'pending_provider', providerReference: null });

    // Hubtel answers but names no transactionId: not the Refund API at all.
    h.routeGet({ 'api-txnstatus': () => ({ data: { data: { status: 'Paid' } } }) });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    await processProviderQueue();
    expect(h.urls(post, 'refund-api')).toBe(0);
    expect(post.mock.calls.some(c => String(c[0]).includes(CHECKOUT))).toBe(false);
    expect(refund().refundApiOrderId).toBeUndefined();
  });

  it('HUB3: 4040 (no completed payment with that id) goes to Finance with the Hubtel message, never refunded', async () => {
    post.mockRejectedValueOnce({
      response: { status: 404, data: { message: `No completed payment with transaction ID ${ORDER}.`, responseCode: '4040' } },
    });
    h.routeGet({ 'api-txnstatus': payment('Paid', 48) });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(refund()).toMatchObject({ status: 'failed', providerRoute: 'refundApi' });
    expect(refund().failureReason).toMatch(/4040/);
    expect(refund().failureReason).toContain('No completed payment with transaction ID');
    expect(paidJournals()).toHaveLength(0);
    expect(T().booking[0].isRefunded).toBe(false);
    // Not asked again and not paid by Send Money.
    await processProviderQueue();
    expect(post).toHaveBeenCalledTimes(1);
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('failed');
  });

  it('HUB3: 4000 "nothing left to refund" is not a refusal: settled only by a Refunded status with the amount, never sent again', async () => {
    post.mockRejectedValueOnce({
      response: { status: 400, data: { message: 'Refund amount must be between 0.01 and 0.', responseCode: '4000' } },
    });
    h.routeGet({ 'api-txnstatus': payment('Paid', 48) });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'refundApi', refundApiOrderId: ORDER });
    // Review fix: Finance sees why it waits; it is not failed (no hand-pay on Paid).
    expect(refund().failureReason).toMatch(/nothing is left to refund/);
    expect(refund().failureReason).toMatch(/4000/);

    // Never asked again, never paid by Send Money.
    await processProviderQueue();
    expect(post).toHaveBeenCalledTimes(1);
    expect(h.urls(post, 'smp')).toBe(0);

    // Still Paid, or Refunded with another amount: nothing completes.
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    h.routeGet({ 'api-txnstatus': payment('Refunded', 40) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);

    h.routeGet({ 'api-txnstatus': payment('Refunded', 48) });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('succeeded');
    expect(paidJournals()).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a partial refund and a card payment go straight to Send Money', async () => {
    refund().amountPesewas = 2000;
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(h.urls(post, 'refund-api')).toBe(0);
    expect(refund()).toMatchObject({ status: 'processing', providerRoute: 'sendMoney', providerReference: refundPayoutReference(REFUND) });
  });

  it('balance pre-check: a Send Money refund the balance does not cover stays queued', async () => {
    refund().amountPesewas = 2000; // partial -> Send Money
    Object.assign(h.S, { 'payout.balanceCheck.enabled': true, 'payout.balanceCheck.feeSource': 'basis_points', 'payout.balanceCheck.feeBasisPoints': 100 });
    h.routeGet({ 'inter-transfers/prepaid': () => ({ data: { responseCode: '0000', data: { amount: 20.19 } } }) });
    expect(await processProviderQueue()).toEqual({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(refund()).toMatchObject({ status: 'pending_provider', amountPesewas: 2000 });

    h.routeGet({ 'inter-transfers/prepaid': () => ({ data: { responseCode: '0000', data: { amount: 20.2 } } }) });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    expect(await processProviderQueue()).toEqual({ sent: 1 });
  });
});

describe('HUB2 disbursement balance pre-check', () => {
  const h = hub2();
  const RIDER = '64b7f0c2a1b2c3d4e5f60b11';
  const rbal = (code: string) => db.__balance(acc.rider(RIDER, code)) as number;
  const wd = () => T().transaction.find(t => t.type === 'WITHDRAWAL')!;
  const balance = (ghs: number | string) => () => ({ data: { responseCode: '0000', data: { amount: ghs } } });

  beforeEach(async () => {
    h.reset();
    Object.assign(h.S, { 'payout.balanceCheck.enabled': true, 'payout.balanceCheck.feeSource': 'basis_points', 'payout.balanceCheck.feeBasisPoints': 100, 'payout.lowBalanceAlertPesewas': 0 });
    jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
      value: key === 'payout.minimumAmount' ? 100 : key === 'payout.maximumPerDay' ? 1_000_000 : null,
    })) as never);
    T().user.push({ id: RIDER, name: 'Kojo Mensah', phoneNumber: '0240000000', role: 'rider', payoutChannel: 'mtn-gh' });
    await postJournal(db, {
      id: 'seed:earnings',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 10000 },
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 10000 },
      ],
    });
  });
  afterEach(() => h.restore());

  it('fee estimate is integer pesewas, rounded up; the gate takes each covered amount off one reading', async () => {
    expect(estimatedPayoutFeePesewas(5000, 100)).toBe(50);
    expect(estimatedPayoutFeePesewas(5001, 100)).toBe(51);
    expect(estimatedPayoutFeePesewas(5000, 0)).toBe(0);
    h.routeGet({ 'inter-transfers/prepaid/2020': balance('101.00') });
    const gate = openBalanceGate();
    expect(await gate.covers(5000, 'A')).toBe(true); // needs 5050
    expect(await gate.covers(5000, 'B')).toBe(true); // needs 5050 -> 0 left
    expect(await gate.covers(100, 'C')).toBe(false);
    expect(gate.shortfallPesewas()).toBe(101);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('P1-MON-HUB5: by default the gate adds the published Send Money fee for the channel', async () => {
    delete h.S['payout.balanceCheck.feeSource']; // not set = the table
    h.routeGet({ 'inter-transfers/prepaid/2020': balance('2037.50') });
    const gate = openBalanceGate();
    expect(await gate.covers(2000, 'A', 'mtn-gh')).toBe(true); // 20.00 + 0.50 -> 2017.00 left
    expect(await gate.covers(200_000, 'B', 'vodafone-gh')).toBe(false); // 2000.00 + 17.50 (Telecel top band)
    expect(await gate.covers(200_000, 'C', 'mtn-gh')).toBe(true); // 2000.00 + 10.00 -> 7.00 left
    expect(await gate.covers(500, 'D')).toBe(true); // 5.00 + 0.10 -> 1.90 left
    expect(gate.balancePesewas()).toBe(190);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a short balance only delays the withdrawal: hold kept, nothing sent, amount unchanged; the sweep sends it later', async () => {
    h.routeGet({ 'inter-transfers/prepaid': balance(10) });
    const res = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'k1');
    expect(res).toMatchObject({ status: 'pending', queued: true });
    expect(post).not.toHaveBeenCalled();
    expect(wd()).toMatchObject({ status: 'pending', amountPesewas: 5000, deferredChannel: 'mtn-gh' });
    expect(wd().sendDeferredAt).toBeInstanceOf(Date);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000); // held
    // The status sync has nothing to ask Hubtel about.
    expect(await walletServices.syncWithdrawalOrBonusStatus(wd().reference)).toMatchObject({ status: 'queued' });

    // Still short: stays queued.
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 0, waiting: 1, shortfallPesewas: 4050 });
    expect(post).not.toHaveBeenCalled();

    // Topped up: sent once, with the original reference.
    h.routeGet({ 'inter-transfers/prepaid': balance('500.00') });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 1, waiting: 0 });
    expect(post.mock.calls[0][1]).toMatchObject({ ClientReference: wd().reference, Amount: 50, Channel: 'mtn-gh' });
    expect(wd().sendDeferredAt).toBeNull();
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 0 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000);
  });

  it('review: a queued withdrawal is sent only to the number it was asked for; a changed number is held for Finance', async () => {
    h.routeGet({ 'inter-transfers/prepaid': balance(10) });
    await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'k9');
    expect(wd()).toMatchObject({ deferredMsisdn: '233240000000', deferredChannel: 'mtn-gh' });
    const rider = T().user.find(u => u.id === RIDER)!;
    rider.phoneNumber = '0240000999';
    rider.payoutChannel = 'vodafone-gh';
    h.routeGet({ 'inter-transfers/prepaid': balance('500.00') });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 0, waiting: 0, held: 1 });
    expect(post).not.toHaveBeenCalled();
    expect(wd().status).toBe('pending');
    expect(wd().sendDeferredAt).toBeInstanceOf(Date);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5000); // hold kept
    expect((console.error as jest.Mock).mock.calls.some(c => String(c[0]).includes('QUEUED_PAYOUT_NUMBER_CHANGED'))).toBe(true);

    // The number is the stored one again: sent once, to the stored network.
    rider.phoneNumber = '0240000000';
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 1, held: 0 });
    expect(post.mock.calls[0][1]).toMatchObject({ ClientReference: wd().reference, Amount: 50, Channel: 'mtn-gh' });
    expect(JSON.stringify(post.mock.calls[0][1])).toContain('233240000000');
  });

  it('a balance that cannot be read does not delay the send', async () => {
    get.mockRejectedValue({ response: { status: 500 } });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
    const res = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'k2');
    expect(res).toMatchObject({ status: 'pending' });
    expect((res as { queued?: boolean }).queued).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('Finance release of a queued withdrawal returns the hold and it can never be sent afterwards', async () => {
    h.routeGet({ 'inter-transfers/prepaid': balance(10) });
    await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh', 'k3');
    wd().createdAt = new Date(Date.now() - 60 * 60_000);
    const out = await executePayoutRelease({
      request: {
        id: 'ap9', type: 'payout.release', payload: { clientReference: wd().reference }, amountPesewas: 5000, currency: 'GHS',
        entityType: 'transaction', entityId: wd().id, makerId: 'maker1', checkerId: 'checker1',
      } as never,
      actor: { userId: 'checker1', role: 'admin' },
    });
    expect(out).toMatchObject({ released: true, neverSent: true });
    expect(wd().status).toBe('failed');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10000);
    h.routeGet({ 'inter-transfers/prepaid': balance(900) });
    expect(await sendDeferredWithdrawals()).toMatchObject({ sent: 0 });
    expect(post).not.toHaveBeenCalled();
  });

  it('a bonus the balance does not cover is refused before anything is written', async () => {
    h.routeGet({ 'inter-transfers/prepaid': balance(1) });
    await expect(
      walletServices.assignBonusToRider(RIDER, 5000, 'Top rider', 'bonus-key-1', { userId: 'admin1', role: 'admin' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'DISBURSEMENT_BALANCE_LOW' });
    expect(T().transaction.filter(t => t.type === 'BONUS')).toHaveLength(0);
    expect(post).not.toHaveBeenCalled();
  });

  it('the admin view returns pesewas and never guesses an unreadable balance', async () => {
    h.routeGet({ 'inter-transfers/prepaid/2020': balance('12.34') });
    const view = await getProviderBalances();
    expect(view.disbursement).toEqual({ configured: true, readable: true, balancePesewas: 1234 });
    expect(view.collection).toEqual({ configured: true, readable: false, balancePesewas: null });
  });
});

describe('HUB2 Collection -> Disbursement transfer (maker-checker, idempotent)', () => {
  const h = hub2();
  const request = (over: Record<string, unknown> = {}) =>
    ({
      id: 'apT1', type: 'provider.transfer', payload: {}, amountPesewas: 50_000, currency: 'GHS',
      entityType: null, entityId: null, makerId: 'maker1', checkerId: 'checker1', ...over,
    }) as never;
  const checker = { userId: 'checker1', role: 'admin' };
  const REF = transferReference('approval:apT1');
  const row = () => T().providerTransfer.find(t => t.id === REF)!;
  const audits = (action: string) => T().auditLog.filter(a => a.action === action).length;

  beforeEach(() => h.reset());
  afterEach(() => h.restore());

  it('classifies the documented answers', () => {
    expect(classifyTransferResponse(200, { responseCode: '0001' })).toBe('accepted');
    expect(classifyTransferResponse(200, { responseCode: '0000' })).toBe('accepted');
    expect(classifyTransferResponse(400, { responseCode: '4000', message: 'Provided client reference already exists.' })).toBe('duplicate');
    expect(classifyTransferResponse(400, { responseCode: '4000', message: 'Disbursement Account Number is invalid' })).toBe('rejected');
    expect(classifyTransferResponse(401, '')).toBe('rejected');
    expect(classifyTransferResponse(undefined, undefined)).toBe('unknown');
    expect(classifyTransferResponse(502, '')).toBe('unknown');
  });

  it('the maker cannot approve their own transfer', async () => {
    await expect(executeProviderTransfer({ request: request({ makerId: 'checker1' }), actor: checker })).rejects.toMatchObject({ statusCode: 403 });
    expect(post).not.toHaveBeenCalled();
    expect(T().providerTransfer).toHaveLength(0);
  });

  it('sends once per approval; a second run re-reads the status and never posts again', async () => {
    h.routeGet({
      'inter-transfers/status': () => ({ data: { code: '200', data: { clientReference: REF, status: 'pending' } } }),
      'inter-transfers/1010': () => ({ data: { responseCode: '0000', data: { amount: 900 } } }),
    });
    post.mockResolvedValue({ status: 200, data: { responseCode: '0001', message: 'Pending' } });
    expect(await executeProviderTransfer({ request: request(), actor: checker })).toMatchObject({
      clientReference: REF, status: 'pending', repeated: false,
    });
    expect(String(post.mock.calls[0][0])).toBe('https://trnf.hubtel.com/api/inter-transfers/1010');
    expect(post.mock.calls[0][1]).toMatchObject({ Amount: 500, ClientReference: REF, DestinationAccountNumber: '2020' });
    expect(row()).toMatchObject({ status: 'pending', amountPesewas: 50_000, source: 'manual', makerId: 'maker1', checkerId: 'checker1' });

    expect(await executeProviderTransfer({ request: request(), actor: checker })).toMatchObject({ status: 'pending', repeated: true });
    expect(post).toHaveBeenCalledTimes(1);
    expect(audits('provider.transfer.requested')).toBe(1);
    // No ledger entry: the money stays inside the provider account.
    expect(T().ledgerJournal).toHaveLength(0);
  });

  it('completes only from the status check, with the approved amount; a forged amount completes nothing', async () => {
    h.routeGet({ 'inter-transfers/1010': () => ({ data: { responseCode: '0000', data: { amount: 900 } } }) });
    post.mockRejectedValue({ code: 'ECONNABORTED' }); // timeout: outcome unknown
    await executeProviderTransfer({ request: request(), actor: checker });
    expect(row().status).toBe('pending');

    h.routeGet({ 'inter-transfers/status': () => ({ data: { data: { clientReference: REF, status: 'success', transferAmount: 1 } } }) });
    expect(await confirmProviderTransfers(REF)).toEqual({ completed: 0, failed: 0 });
    expect(row().status).toBe('pending');

    h.routeGet({ 'inter-transfers/status': () => ({ data: { data: { id: 77, clientReference: REF, status: 'success', transferAmount: 500 } } }) });
    expect(await confirmProviderTransfers(REF)).toEqual({ completed: 1, failed: 0 });
    expect(row()).toMatchObject({ status: 'success', hubtelId: '77' });
    expect(audits('provider.transfer.completed')).toBe(1);
    expect(await confirmProviderTransfers(REF)).toEqual({ completed: 0, failed: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a clear refusal fails the transfer; a low Collection balance sends nothing', async () => {
    h.routeGet({ 'inter-transfers/1010': () => ({ data: { responseCode: '0000', data: { amount: 900 } } }) });
    post.mockRejectedValue({ response: { status: 400, data: { responseCode: '4000', message: 'Disbursement Account Number is invalid' } } });
    expect(await executeProviderTransfer({ request: request(), actor: checker })).toMatchObject({ status: 'failed' });
    expect(row().status).toBe('failed');

    h.routeGet({ 'inter-transfers/1010': () => ({ data: { responseCode: '0000', data: { amount: 10 } } }) });
    await expect(executeProviderTransfer({ request: request({ id: 'apT2' }), actor: checker })).rejects.toMatchObject({
      statusCode: 409, code: 'COLLECTION_BALANCE_LOW',
    });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('automatic top-up is off by default and capped when on', async () => {
    expect(await maybeAutoTopUp(5000)).toMatchObject({ started: false, reason: 'off' });
    Object.assign(h.S, { 'payout.autoTopUp': true, 'payout.autoTopUp.dailyCapPesewas': 3000 });
    h.routeGet({
      'inter-transfers/status': () => ({ data: { data: null } }),
      'inter-transfers/1010': () => ({ data: { responseCode: '0000', data: { amount: 900 } } }),
    });
    post.mockResolvedValue({ status: 200, data: { responseCode: '0001' } });
    expect(await maybeAutoTopUp(5000)).toMatchObject({ started: true, amountPesewas: 3000 });
    expect(T().providerTransfer[0]).toMatchObject({ source: 'auto', amountPesewas: 3000, status: 'pending' });
    // One pending transfer at a time.
    expect(await maybeAutoTopUp(5000)).toMatchObject({ started: false, reason: 'transfer_pending' });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('HUB2 wallet name lookup before a payout', () => {
  const h = hub2();
  const RIDER = '64b7f0c2a1b2c3d4e5f60c11';
  const rider = () => T().user.find(u => u.id === RIDER)!;
  const user = () => ({ id: RIDER, name: 'Kofi Mensah', phoneNumber: '0240000301' });
  const wallet = (name: string, isRegistered = true) => () => ({
    data: { responseCode: '0000', message: 'Success', data: { isRegistered, name, status: 'active', profile: 'Subscriber' } },
  });

  beforeEach(() => {
    h.reset();
    h.S['payout.verification.mode'] = 'record';
    T().user.push({ ...user(), role: 'rider', payoutChannel: 'mtn-gh' });
  });
  afterEach(() => h.restore());

  it('name rule (provisional): shared words, any order and case', () => {
    expect(payoutNameMatches('Kofi Mensah', 'MENSAH KOFI A.')).toBe(true);
    expect(payoutNameMatches('Kofi', 'Kofi Mensah')).toBe(true);
    expect(payoutNameMatches('Kofi Mensah', 'Ama Owusu')).toBe(false);
    expect(payoutNameMatches('Kofi Mensah', 'Kofi Owusu')).toBe(false);
    expect(payoutNameMatches('', 'Kofi')).toBe(false);
  });

  it('off (or no setting): no lookup at all', async () => {
    delete h.S['payout.verification.mode'];
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'skipped' });
    expect(get).not.toHaveBeenCalled();
  });

  it('record mode: stores the name and time, looks up once per number, never blocks a mismatch', async () => {
    h.routeGet({ 'rnv.hubtel.com': wallet('Kofi Mensah') });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'matched' });
    expect(String(get.mock.calls[0][0])).toBe(
      'https://rnv.hubtel.com/v2/merchantaccount/merchants/1010/mobilemoney/verify?channel=mtn-gh&customerMsisdn=233240000301',
    );
    expect(rider()).toMatchObject({
      payoutVerifiedMsisdn: '233240000301', payoutVerifiedChannel: 'mtn-gh', payoutVerifiedName: 'Kofi Mensah', payoutVerifyStatus: 'matched',
    });
    expect(rider().payoutVerifiedAt).toBeInstanceOf(Date);
    await checkPayoutWallet(user(), 'mtn-gh');
    expect(get).toHaveBeenCalledTimes(1);

    // The number changes: looked up again; a mismatch is flagged, not blocked.
    h.routeGet({ 'rnv.hubtel.com': wallet('Ama Owusu') });
    expect(await checkPayoutWallet({ ...user(), phoneNumber: '0240000302' }, 'mtn-gh')).toEqual({ status: 'mismatch' });
    expect(rider()).toMatchObject({ payoutVerifiedMsisdn: '233240000302', payoutVerifiedName: 'Ama Owusu', payoutVerifyStatus: 'mismatch' });
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.verification_mismatch')).toHaveLength(1);
  });

  it('record mode: a number that is not registered is recorded, not blocked here (Hubtel answers 3050)', async () => {
    get.mockRejectedValue({ response: { status: 404, data: { responseCode: '3000', message: 'Not found' } } });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'not_registered' });
    expect(rider().payoutVerifyStatus).toBe('not_registered');
  });

  it('a lookup error never blocks in record mode and is tried again next time', async () => {
    get.mockRejectedValue({ response: { status: 424, data: { responseCode: '2001' } } });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'error' });
    get.mockRejectedValue({ response: { status: 404 } }); // bare 404 proves nothing
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'error' });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('review: enforce mode fails closed on a lookup error (name review), until a lookup matches', async () => {
    h.S['payout.verification.mode'] = 'enforce';
    get.mockRejectedValue({ response: { status: 424, data: { responseCode: '2001' } } });
    await expect(checkPayoutWallet(user(), 'mtn-gh')).rejects.toMatchObject({ statusCode: 409, code: 'PAYOUT_NAME_REVIEW_REQUIRED' });
    expect(rider().payoutVerifyStatus).toBe('error');
    h.routeGet({ 'rnv.hubtel.com': wallet('Kofi Mensah') });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'matched' });
  });

  it('review: a matched number is judged again when the rider changes name (no new lookup)', async () => {
    h.routeGet({ 'rnv.hubtel.com': wallet('Kofi Mensah') });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'matched' });
    expect(await checkPayoutWallet({ ...user(), name: 'Ama Owusu' }, 'mtn-gh')).toEqual({ status: 'mismatch' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(rider().payoutVerifyStatus).toBe('mismatch');
    expect(T().auditLog.filter(a => a.action === 'wallet.payout.verification_mismatch')).toHaveLength(1);
    h.S['payout.verification.mode'] = 'enforce';
    await expect(checkPayoutWallet({ ...user(), name: 'Ama Owusu' }, 'mtn-gh')).rejects.toMatchObject({ code: 'PAYOUT_NAME_REVIEW_REQUIRED' });
  });

  it('enforce mode: not registered is refused; a mismatch waits for the Finance approval', async () => {
    h.S['payout.verification.mode'] = 'enforce';
    h.routeGet({ 'rnv.hubtel.com': wallet('', false) });
    await expect(checkPayoutWallet(user(), 'mtn-gh')).rejects.toMatchObject({ statusCode: 400, code: 'PAYOUT_NUMBER_NOT_MOMO' });

    h.routeGet({ 'rnv.hubtel.com': wallet('Ama Owusu') });
    await expect(checkPayoutWallet(user(), 'mtn-gh')).rejects.toMatchObject({ statusCode: 409, code: 'PAYOUT_NAME_REVIEW_REQUIRED' });
    await expect(checkPayoutWallet(user(), 'mtn-gh')).rejects.toMatchObject({ code: 'PAYOUT_NAME_REVIEW_REQUIRED' });

    const request = {
      id: 'apN1', type: 'payout.name_review', payload: { riderId: RIDER, msisdn: '0240000301', channel: 'mtn-gh' },
      amountPesewas: null, currency: 'GHS', entityType: 'user', entityId: RIDER, makerId: 'maker1', checkerId: 'checker1',
    } as never;
    const checker = { userId: 'checker1', role: 'admin' };
    await expect(executePayoutNameReview({ request, actor: { userId: 'maker1', role: 'admin' } })).rejects.toMatchObject({ statusCode: 403 });
    // Review fix: the approval is for one number + network. A request without
    // the pair, for another network, or after the rider changed number is refused.
    const other = (payload: Record<string, unknown>) => ({ ...(request as object), id: 'apN2', payload }) as never;
    await expect(executePayoutNameReview({ request: other({ riderId: RIDER }), actor: checker })).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      executePayoutNameReview({ request: other({ riderId: RIDER, msisdn: '0240000301', channel: 'vodafone-gh' }), actor: checker }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYOUT_NUMBER_CHANGED' });
    rider().phoneNumber = '0240000388';
    await expect(executePayoutNameReview({ request, actor: checker })).rejects.toMatchObject({ statusCode: 409, code: 'PAYOUT_NUMBER_CHANGED' });
    expect(rider().payoutNameApprovedMsisdn).toBeUndefined();
    rider().phoneNumber = '0240000301';
    expect(await executePayoutNameReview({ request, actor: { userId: 'checker1', role: 'admin' } })).toEqual({ approved: true, repeated: false });
    expect(await executePayoutNameReview({ request, actor: { userId: 'checker1', role: 'admin' } })).toEqual({ approved: true, repeated: true });
    expect(await checkPayoutWallet(user(), 'mtn-gh')).toEqual({ status: 'mismatch' });
    expect(rider()).toMatchObject({ payoutNameApprovedMsisdn: '233240000301', payoutNameApprovedChannel: 'mtn-gh' });

    // The approval covers that number only.
    await expect(checkPayoutWallet({ ...user(), phoneNumber: '0240000399' }, 'mtn-gh')).rejects.toMatchObject({
      code: 'PAYOUT_NAME_REVIEW_REQUIRED',
    });
  });
});
