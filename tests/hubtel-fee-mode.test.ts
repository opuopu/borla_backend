// P1-MON-HUB6 (CD-118, CD-48; owner 2026-12-01): Hubtel's fee page is the
// source of truth. Send Money fee out of the principal (gross-up so the
// recipient gets the full payout), actuals posted to the ledger, and who bore
// the fee of a collection. Prisma is the in-memory fake.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});
jest.mock('../src/app/modules/settings/settings.service', () => ({
  ...jest.requireActual('../src/app/modules/settings/settings.service'),
  getSetting: jest.fn(),
}));
jest.mock('../src/app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn() },
}));
jest.mock('../src/app/utils/socket', () => ({ emitToUser: jest.fn() }));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import config from '../src/app/config';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { customerAccount, platformAccount, postJournal, riderAccount } from '../src/app/modules/ledger/ledger.service';
import { moneyPostings } from '../src/app/modules/ledger/ledger.postings';
import { payoutBalanceNeedPesewas } from '../src/app/modules/payments/hubtel.balance';
import { payoutActuals, payoutSendPesewasFor, sentPesewasOf } from '../src/app/modules/payments/hubtel.payoutFee';
import { collectionActuals } from '../src/app/modules/payments/payment.collectionFee';
import { paymentServices } from '../src/app/modules/payments/payment.service';
import {
  confirmProviderRefunds,
  processProviderQueue,
  refundPayoutReference,
} from '../src/app/modules/refunds/refund.service';
import { governanceOf, SETTINGS as REGISTRY } from '../src/app/modules/settings/settings.constants';
import { getSetting, settingsServices } from '../src/app/modules/settings/settings.service';
import { walletServices } from '../src/app/modules/wallets/wallet.service';
import { hubtelFeePesewas, sendGrossUpPesewas, sendNetOfPrincipalPesewas } from '../src/app/utils/hubtelFees';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const post = axios.post as jest.Mock;
const get = axios.get as jest.Mock;
const setting = getSetting as jest.Mock;
const cfg = config as Record<string, unknown>;
const S: Record<string, unknown> = {};
const platform = (code: string) => db.__balance(acc.platform(code)) as number;
const feeExpense = () => platform(ACCOUNT.providerFeesExpense.code);
const provider = () => platform(ACCOUNT.providerCollection.code);
const alerts = (name: string) =>
  (console.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes(`ALERT ${name}`)).length;

const savedCfg = { id: cfg.HUBTEL_API_ID, key: cfg.HUBTEL_API_KEY, prepaid: cfg.HUBTEL_PREPAID_ID, pos: cfg.HUBTEL_POS_ID };
beforeEach(() => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  for (const k of Object.keys(S)) delete S[k];
  post.mockReset();
  get.mockReset();
  setting.mockReset();
  setting.mockImplementation(async (key: string) => S[key]);
  Object.assign(cfg, { HUBTEL_API_ID: 'id', HUBTEL_API_KEY: 'key', HUBTEL_PREPAID_ID: '2020', HUBTEL_POS_ID: '1010' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  Object.assign(cfg, {
    HUBTEL_API_ID: savedCfg.id,
    HUBTEL_API_KEY: savedCfg.key,
    HUBTEL_PREPAID_ID: savedCfg.prepaid,
    HUBTEL_POS_ID: savedCfg.pos,
  });
  jest.restoreAllMocks();
});

describe('payout.feeMode setting', () => {
  it('defaults to the fee page reading and is a governed money setting', () => {
    const def = REGISTRY['payout.feeMode'];
    expect(def.default).toBe('from_principal');
    expect(def.schema.safeParse('on_top').success).toBe(true);
    expect(def.schema.safeParse('from_principal').success).toBe(true);
    expect(def.schema.safeParse('net').success).toBe(false);
    expect(governanceOf('payout.feeMode')).toBe('money');
  });
});

describe('sendGrossUpPesewas: fee taken out of the principal', () => {
  const gross = (net: number, channel = 'mtn-gh') => sendGrossUpPesewas(channel, net).grossPesewas;

  it('GHS 20, 50 and 100 payouts', () => {
    expect(sendGrossUpPesewas('mtn-gh', 2_000)).toEqual({ grossPesewas: 2_050, feePesewas: 50 }); // flat 0.50
    // 50.00 + 0.50 = 50.50 is in the 1% band: 50.50 / 1.01 = 50.00.
    expect(sendGrossUpPesewas('mtn-gh', 5_000)).toEqual({ grossPesewas: 5_050, feePesewas: 50 });
    expect(sendGrossUpPesewas('mtn-gh', 10_000)).toEqual({ grossPesewas: 10_100, feePesewas: 100 }); // 1%
  });

  it('flat bands: amount + fee while the result stays inside the band', () => {
    expect(gross(1)).toBe(2);
    expect(gross(99)).toBe(100); // 1.00 is still the 0.01 band
    expect(gross(990)).toBe(1_000); // 10.00 is still the 0.10 band
    expect(gross(4_950)).toBe(5_000); // 50.00 is still the 0.50 band
  });

  it('crossing 1.00 -> 1.01 and 10.00 -> 10.01: the band of the gross decides', () => {
    // 1.00 + 0.01 = 1.01 costs 0.10 there, so 1.10 must be sent.
    expect(gross(100)).toBe(110);
    expect(sendNetOfPrincipalPesewas('mtn-gh', 101)).toBe(91);
    // 9.91 + 0.10 = 10.01 costs 0.50 there, so 10.41 must be sent.
    expect(gross(991)).toBe(1_041);
  });

  it('crossing 50.00 -> 50.01: the gross moves into the 1% band and is recomputed there', () => {
    expect(gross(4_951)).toBe(5_001); // 5001 / 1.01 = 4951.48 -> 4951
    expect(sendNetOfPrincipalPesewas('mtn-gh', 5_000)).toBe(4_950);
    expect(sendNetOfPrincipalPesewas('mtn-gh', 5_001)).toBe(4_951);
    expect(gross(5_001)).toBe(5_052); // ceil(5001 x 1.01) = 5052 (5051 would net 5000)
    expect(sendNetOfPrincipalPesewas('mtn-gh', 5_051)).toBe(5_000);
  });

  it('crossing 500.00 -> 500.01: the 1% band cannot reach the net, the flat 5.00 band can', () => {
    expect(gross(49_504)).toBe(50_000); // 50000 / 1.01 = 49504.95 -> 49504
    // 495.05 needs more than 500.00; 500.01 costs a flat 5.00, so 500.05.
    expect(gross(49_505)).toBe(50_005);
    expect(sendNetOfPrincipalPesewas('mtn-gh', 50_001)).toBe(49_501);
    expect(gross(50_000)).toBe(50_500);
    expect(gross(50_001)).toBe(50_501);
  });

  it('crossing 1000.00 -> 1000.01, and the dearer Telecel top band', () => {
    expect(gross(99_500)).toBe(100_000);
    expect(gross(99_501)).toBe(100_501); // 10.00 in the top band
    expect(gross(99_501, 'vodafone-gh')).toBe(101_251); // 17.50 for Telecel
    expect(gross(3_000_000)).toBe(3_001_000); // above the last band: the top fee
  });

  it('every amount up to GHS 1,100: the recipient gets exactly the payout, from the smallest stable gross', () => {
    for (const channel of ['mtn-gh', 'vodafone-gh']) {
      // The best net reachable so far, to prove no smaller gross would do.
      let g = 1;
      let bestBelow = 0;
      for (let net = 1; net <= 110_000; net++) {
        const out = sendGrossUpPesewas(channel, net);
        if (!Number.isSafeInteger(out.grossPesewas)) throw new Error(`net ${net}: gross`);
        if (sendNetOfPrincipalPesewas(channel, out.grossPesewas) !== net) {
          throw new Error(`net ${net}: gross ${out.grossPesewas} delivers ${sendNetOfPrincipalPesewas(channel, out.grossPesewas)}`);
        }
        for (; g < out.grossPesewas; g++) bestBelow = Math.max(bestBelow, sendNetOfPrincipalPesewas(channel, g));
        if (bestBelow >= net) throw new Error(`net ${net}: a gross below ${out.grossPesewas} already delivers it`);
        if (out.feePesewas !== out.grossPesewas - net || out.feePesewas <= 0) throw new Error(`net ${net}: fee`);
      }
    }
  });

  it('zero costs nothing; a fraction of a pesewa is refused', () => {
    expect(sendGrossUpPesewas('mtn-gh', 0)).toEqual({ grossPesewas: 0, feePesewas: 0 });
    expect(() => sendGrossUpPesewas('mtn-gh', 10.5)).toThrow();
  });
});

describe('request Amount and balance need per fee mode', () => {
  it('on_top sends the payout itself; from_principal sends the gross', () => {
    expect(payoutSendPesewasFor('on_top', 5_000, 'mtn-gh')).toBe(5_000);
    expect(payoutSendPesewasFor('from_principal', 5_000, 'mtn-gh')).toBe(5_050);
    expect(payoutSendPesewasFor('from_principal', 49_505, 'mtn-gh')).toBe(50_005);
  });

  it('the balance pre-check needs the grossed amount (from_principal) or amount + fee (on_top)', () => {
    const onTopFee = (n: number) => hubtelFeePesewas('send', 'mtn-gh', n);
    expect(payoutBalanceNeedPesewas('on_top', 49_505, onTopFee(49_505), 'mtn-gh')).toBe(49_505 + 495);
    expect(payoutBalanceNeedPesewas('from_principal', 49_505, onTopFee(49_505), 'mtn-gh')).toBe(50_005);
    expect(payoutBalanceNeedPesewas('from_principal', 2_000, 50, 'mtn-gh')).toBe(2_050);
    // Unknown channel: the dearer table.
    expect(payoutBalanceNeedPesewas('from_principal', 99_501, 0, null)).toBe(101_251);
    // Never below the configured on-top estimate (basis_points source).
    expect(payoutBalanceNeedPesewas('from_principal', 2_000, 500, 'mtn-gh')).toBe(2_500);
  });

  it('a stored sent amount is used only when it is above the payout', () => {
    expect(sentPesewasOf(5_000, 5_050)).toBe(5_050);
    expect(sentPesewasOf(5_000, null)).toBe(5_000);
    expect(sentPesewasOf(5_000, undefined)).toBe(5_000);
    expect(sentPesewasOf(5_000, 4_000)).toBe(5_000);
  });
});

describe('payoutActuals', () => {
  it('on_top, as before: fee = charges, recipient gets the amount', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_000, chargesPesewas: 50 })).toEqual({
      debitedPesewas: 5_050, feePesewas: 50, receivedPesewas: 5_000, recipientDiffPesewas: 0, mismatch: false,
    });
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_000, chargesPesewas: 50, debitedPesewas: 5_050 })).toMatchObject({
      feePesewas: 50, mismatch: false,
    });
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_000, chargesPesewas: 0 })).toMatchObject({
      feePesewas: 0, mismatch: false,
    });
  });

  it('charges not reported are not a mismatch on their own; an unexpected debit is', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 0 })).toEqual({
      debitedPesewas: 5_050, feePesewas: 50, receivedPesewas: null, recipientDiffPesewas: null, mismatch: false,
    });
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 0, debitedPesewas: 5_050 }).mismatch).toBe(false);
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 0, debitedPesewas: 5_100 })).toMatchObject({
      feePesewas: 100, mismatch: true,
    });
  });

  it('one pesewa over on a grossed-up payout (unknown percent rounding) is tolerated; two are not', () => {
    expect(payoutActuals({ netPesewas: 10_001, sentPesewas: 10_102, chargesPesewas: 100 }).mismatch).toBe(false);
    expect(payoutActuals({ netPesewas: 10_001, sentPesewas: 10_102, chargesPesewas: 99 }).mismatch).toBe(true);
    expect(payoutActuals({ netPesewas: 10_001, sentPesewas: 10_102, chargesPesewas: 102 }).mismatch).toBe(true);
  });

  it('from_principal, charges as estimated: the grossed part is the fee, nobody is short', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 50 })).toEqual({
      debitedPesewas: 5_050, feePesewas: 50, receivedPesewas: 5_000, recipientDiffPesewas: 0, mismatch: false,
    });
  });

  it('from_principal but Hubtel charged on top: actual debit posted, over-paid flagged', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 50, debitedPesewas: 5_100 })).toEqual({
      debitedPesewas: 5_100, feePesewas: 100, receivedPesewas: 5_050, recipientDiffPesewas: 50, mismatch: true,
    });
  });

  it('from_principal with a higher fee than estimated: short-paid flagged', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_050, chargesPesewas: 60 })).toMatchObject({
      feePesewas: 50, receivedPesewas: 4_990, recipientDiffPesewas: -10, mismatch: true,
    });
  });

  it('on_top but Hubtel took the fee out of the amount: short-paid flagged, no fee above the payout', () => {
    expect(payoutActuals({ netPesewas: 5_000, sentPesewas: 5_000, chargesPesewas: 50, debitedPesewas: 5_000 })).toMatchObject({
      feePesewas: 0, receivedPesewas: 4_950, recipientDiffPesewas: -50, mismatch: true,
    });
  });
});

describe('withdrawal with payout.feeMode = from_principal', () => {
  const RIDER = '64b7f0c2a1b2c3d4e5f60a01';
  const rbal = (code: string) => db.__balance(acc.rider(RIDER, code)) as number;
  const wd = () => T().transaction.find(t => t.type === 'WITHDRAWAL')!;
  const status = (data: Record<string, unknown>) =>
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { transactionStatus: 'success', TransactionId: 'h1', ...data } } });

  beforeEach(async () => {
    S['payout.feeMode'] = 'from_principal';
    jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
      value: ({ 'payout.minimumAmount': 2000, 'payout.maximumPerDay': 200000 } as Record<string, number>)[key],
      version: 1,
    })) as any);
    T().user.push({ id: RIDER, name: 'Kojo', phoneNumber: '0240000000', role: 'rider', wallet: { id: 'w1' } });
    await postJournal(db, {
      id: 'seed:earnings',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 10_000 },
        { account: riderAccount(ACCOUNT.withdrawable, RIDER), side: 'CREDIT', amountPesewas: 10_000 },
      ],
    });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
  });

  it('sends the grossed Amount; the hold and the row stay the payout', async () => {
    const out = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    expect(out).toMatchObject({ status: 'pending', amount: 50 });
    expect(post.mock.calls[0][1].Amount).toBe(50.5);
    expect(wd()).toMatchObject({ amountPesewas: 5_000, payoutSentPesewas: 5_050, status: 'pending' });
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5_000);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5_000);
  });

  it('the default (setting not stored) is from_principal; on_top sends the payout itself', async () => {
    delete S['payout.feeMode'];
    await walletServices.requestRiderWithdrawal(RIDER, 20, 'mtn-gh');
    expect(post.mock.calls[0][1].Amount).toBe(20.5);
    S['payout.feeMode'] = 'on_top';
    await walletServices.requestRiderWithdrawal(RIDER, 20, 'mtn-gh');
    expect(post.mock.calls[1][1].Amount).toBe(20);
    expect(T().transaction[1].payoutSentPesewas ?? null).toBeNull();
  });

  it('paid as estimated: Borla bears the fee, the journal balances on what Hubtel took, no alert', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    status({ Amount: 50.5, Charges: 0.5 });
    expect(await walletServices.syncWithdrawalOrBonusStatus(clientReference)).toMatchObject({ success: true });
    await walletServices.syncWithdrawalOrBonusStatus(clientReference);

    expect(wd().status).toBe('success');
    expect(T().ledgerJournal.filter(j => j.id === `wd:${wd().id}:paid`)).toHaveLength(1);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5_000); // the rider paid 50.00, not 50.50
    expect(feeExpense()).toBe(50);
    expect(provider()).toBe(10_000 - 5_050);
    expect(alerts('PAYOUT_FEE_ACTUALS_MISMATCH')).toBe(0);
    expect(alerts('PAYOUT_RECIPIENT_SHORT_PAID')).toBe(0);
  });

  it('Hubtel charged on top after all (AmountDebited = Amount + Charges): actuals posted, Finance alerted', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    status({ Amount: 50.5, Charges: 0.5, AmountDebited: 51 });
    await walletServices.syncWithdrawalOrBonusStatus(clientReference);

    expect(wd().status).toBe('success');
    expect(feeExpense()).toBe(100);
    expect(provider()).toBe(10_000 - 5_100);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(5_000);
    expect(alerts('PAYOUT_FEE_ACTUALS_MISMATCH')).toBe(1);
  });

  it('a higher fee than estimated: settled on the debit, short-paid alert', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    status({ Amount: 50.5, Charges: 0.6 });
    await walletServices.syncWithdrawalOrBonusStatus(clientReference);

    expect(wd().status).toBe('success');
    expect(feeExpense()).toBe(50);
    expect(provider()).toBe(10_000 - 5_050);
    expect(alerts('PAYOUT_RECIPIENT_SHORT_PAID')).toBe(1);
  });

  it('a fee mode that cannot be read sends nothing and holds nothing', async () => {
    setting.mockImplementation(async (key: string) => {
      if (key === 'payout.feeMode') throw new Error('db down');
      return S[key];
    });
    await expect(walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh')).rejects.toMatchObject({ statusCode: 503 });
    expect(post).not.toHaveBeenCalled();
    expect(T().transaction).toHaveLength(0);
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10_000);
  });

  it('a paid status without charges settles on the amount sent and does not alert', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    status({ Amount: 50.5 });
    await walletServices.syncWithdrawalOrBonusStatus(clientReference);
    expect(wd().status).toBe('success');
    expect(feeExpense()).toBe(50);
    expect(alerts('PAYOUT_FEE_ACTUALS_MISMATCH')).toBe(0);
    expect(alerts('PAYOUT_RECIPIENT_SHORT_PAID')).toBe(0);
  });

  it('a paid status naming another amount than the one sent settles nothing', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    status({ Amount: 50, Charges: 0.5 });
    expect(await walletServices.syncWithdrawalOrBonusStatus(clientReference)).toMatchObject({
      success: false, status: 'amount_mismatch',
    });
    expect(wd().status).toBe('pending');
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(5_000);
    expect(alerts('PAYOUT_AMOUNT_MISMATCH')).toBe(1);
  });

  it('a failed payout gives back the payout only (never the grossed amount)', async () => {
    const { clientReference } = await walletServices.requestRiderWithdrawal(RIDER, 50, 'mtn-gh');
    get.mockResolvedValue({ data: { ResponseCode: 'success', Data: { transactionStatus: 'failed' } } });
    await walletServices.syncWithdrawalOrBonusStatus(clientReference);
    expect(wd().status).toBe('failed');
    expect(rbal(ACCOUNT.withdrawable.code)).toBe(10_000);
    expect(rbal(ACCOUNT.payoutInTransit.code)).toBe(0);
    expect(feeExpense()).toBe(0);
  });
});

describe('Send Money refund with payout.feeMode = from_principal', () => {
  const CUSTOMER = '64b7f0c2a1b2c3d4e5f60b01';
  const BOOKING = '64b7f0c2a1b2c3d4e5f60b02';
  const REFUND = `refund:${BOOKING}:auto_unassigned:t1`;
  const REF = refundPayoutReference(REFUND);
  const refund = () => T().refund.find(r => r.id === REFUND)!;

  beforeEach(async () => {
    Object.assign(S, { 'refund.providerCallsEnabled': true, 'refund.provider': 'sendMoney', 'payout.feeMode': 'from_principal' });
    T().user.push({ id: CUSTOMER, name: 'Ama', phoneNumber: '0240000101', role: 'user', payoutChannel: null });
    T().booking.push({ id: BOOKING, userId: CUSTOMER, isRefunded: false });
    T().refund.push({
      id: REFUND, bookingId: BOOKING, customerId: CUSTOMER, transactionId: 't1', kind: 'auto_unassigned',
      amountPesewas: 4_000, status: 'pending_provider', reason: 'No rider', jobNumber: 'BB-1', providerReference: null,
    });
    await postJournal(db, {
      id: 'seed:refund-payable',
      kind: 'momo_received',
      actor: { type: 'system' },
      legs: [
        { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 4_000 },
        { account: customerAccount(ACCOUNT.refundPayable, CUSTOMER), side: 'CREDIT', amountPesewas: 4_000 },
      ],
    });
    post.mockResolvedValue({ status: 200, data: { ResponseCode: '0001' } });
  });

  it('sends refund + fee so the customer gets the full refund; the refund amount is unchanged', async () => {
    expect(await processProviderQueue()).toEqual({ sent: 1 });
    expect(post.mock.calls[0][1]).toMatchObject({ ClientReference: REF, Amount: 40.5 });
    expect(refund()).toMatchObject({ status: 'processing', amountPesewas: 4_000, providerSentPesewas: 4_050 });

    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'success', Amount: 40.5, Fees: 0.5 } },
    });
    expect(await confirmProviderRefunds()).toEqual({ completed: 1 });
    expect(refund().status).toBe('succeeded');
    expect(db.__balance(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code))).toBe(0);
    expect(feeExpense()).toBe(50);
    expect(provider()).toBe(4_000 - 4_050);
    expect(alerts('PAYOUT_RECIPIENT_SHORT_PAID')).toBe(0);
    expect(alerts('PAYOUT_FEE_ACTUALS_MISMATCH')).toBe(0);
  });

  it('a status naming the bare refund amount (not the Amount sent) completes nothing', async () => {
    await processProviderQueue();
    get.mockResolvedValue({
      data: { ResponseCode: 'success', Data: { ClientReference: REF, transactionStatus: 'success', Amount: 40, Fees: 0.5 } },
    });
    expect(await confirmProviderRefunds()).toEqual({ completed: 0 });
    expect(refund().status).toBe('processing');
    expect(alerts('REFUND_PAYOUT_AMOUNT_MISMATCH')).toBe(1);
  });
});

describe('collectionActuals: who bore the checkout fee', () => {
  it('business pays (sandbox: 1.00 / 0.02 / 0.98): the shortfall is Borla\'s fee', () => {
    expect(collectionActuals({ expectedPesewas: 100, amountPesewas: 100, chargesPesewas: 2, afterChargesPesewas: 98 })).toEqual({
      ok: true, feePesewas: 2, customerPaidFeePesewas: 0, feeUnclear: false,
    });
  });

  it('consumer pays on top: Borla nets the amount charged, no fee expense', () => {
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_050, chargesPesewas: 50, afterChargesPesewas: 4_000 })).toEqual({
      ok: true, feePesewas: 0, customerPaidFeePesewas: 50, feeUnclear: false,
    });
    // Hubtel names the principal as `amount` and Borla still nets all of it.
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: 50, afterChargesPesewas: 4_000 })).toEqual({
      ok: true, feePesewas: 0, customerPaidFeePesewas: 50, feeUnclear: false,
    });
  });

  it('a shortfall that is not the reported charges: the charges are posted and the fee is flagged', () => {
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: 50, afterChargesPesewas: 3_922 })).toMatchObject({
      ok: true, feePesewas: 50, feeUnclear: true,
    });
    // A wrong amountAfterCharges can never book the whole payment as a fee.
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: 78, afterChargesPesewas: 0 })).toMatchObject({
      ok: true, feePesewas: 78, feeUnclear: true,
    });
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: null, afterChargesPesewas: 3_922 })).toMatchObject({
      ok: true, feePesewas: 0, feeUnclear: true,
    });
  });

  it('no amountAfterCharges: the reported charges, as before', () => {
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: 78, afterChargesPesewas: null })).toMatchObject({
      ok: true, feePesewas: 78,
    });
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_000, chargesPesewas: null, afterChargesPesewas: null })).toMatchObject({
      ok: true, feePesewas: 0,
    });
  });

  it('fails closed on any other amount', () => {
    const bad = { ok: false, reason: 'AMOUNT_MISMATCH' };
    // More than charged without the three fields agreeing.
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_050, chargesPesewas: 50, afterChargesPesewas: null })).toEqual(bad);
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_050, chargesPesewas: 40, afterChargesPesewas: 4_000 })).toEqual(bad);
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 4_050, chargesPesewas: 50, afterChargesPesewas: 3_950 })).toEqual(bad);
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: 3_900, chargesPesewas: 0, afterChargesPesewas: 3_900 })).toEqual(bad);
    expect(collectionActuals({ expectedPesewas: 4_000, amountPesewas: null, chargesPesewas: 0, afterChargesPesewas: 4_000 })).toEqual({
      ok: false, reason: 'AMOUNT_NOT_CONFIRMED',
    });
  });
});

describe('collection posting from the status check', () => {
  const RIDER = '64b7f0c2a1b2c3d4e5f60c00';
  const USER = '64b7f0c2a1b2c3d4e5f60c01';
  const BOOKING = '64b7f0c2a1b2c3d4e5f60c02';
  const held = () => db.__balance(acc.customer(USER, ACCOUNT.customerFundsHeld.code)) as number;
  const paid = (data: Record<string, unknown>) =>
    get.mockResolvedValue({ data: { data: { status: 'Paid', transactionId: 'h9', ...data } } });

  beforeEach(() => {
    jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
      value: ({
        'commission.rateBasisPoints': 2500,
        'tax.vatBasisPoints': 0,
        'tax.nhilBasisPoints': 0,
        'tax.getFundBasisPoints': 0,
        'payment.momoRetryMinutes': 10,
      } as Record<string, number>)[key],
      version: 1,
    })) as any);
    T().booking.push({
      id: BOOKING, userId: USER, riderId: RIDER, jobNumber: 'BB-261201-0001', status: 'garbage_collected',
      isPaid: false, isPaidByCustomer: false, paymentReceivable: false, paymentMethod: 'hubtel',
      pricePesewas: 4000, price: 40, eventSeq: 0,
      garbageCollectedAt: new Date(), updatedAt: new Date(), createdAt: new Date(),
    });
    T().transaction.push({
      id: 't1', reference: 'BK1700', clientReference: 'BK1700', type: 'RIDE_PAYMENT', status: 'pending',
      amount: 40, amountPesewas: 4000, bookingId: BOOKING, userId: USER, createdAt: new Date(),
    });
  });

  it('business pays: Borla nets amountAfterCharges, the shortfall is the fee expense', async () => {
    paid({ amount: 40, charges: 0.78, amountAfterCharges: 39.22 });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: true, status: 'Paid' });
    expect(held()).toBe(4_000); // the job price is untouched
    expect(provider()).toBe(3_922);
    expect(feeExpense()).toBe(78);
  });

  it('consumer pays on top: Borla nets the job price and books no fee', async () => {
    paid({ amount: 40.5, charges: 0.5, amountAfterCharges: 40 });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: true, status: 'Paid' });
    expect(held()).toBe(4_000);
    expect(provider()).toBe(4_000);
    expect(feeExpense()).toBe(0);
    expect(T().transaction[0]).toMatchObject({ status: 'success', amountPesewas: 4_000 });
  });

  it('amountAfterCharges that does not match the charges: credited in full, charges posted, Finance alerted', async () => {
    paid({ amount: 40, charges: 0.78, amountAfterCharges: 0 });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: true });
    expect(held()).toBe(4_000);
    expect(feeExpense()).toBe(78);
    expect(provider()).toBe(3_922);
    expect(alerts('COLLECTION_FEE_UNCLEAR')).toBe(1);
  });

  it('a larger amount that the fields do not explain is never credited', async () => {
    paid({ amount: 40.5, charges: 0.5 });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: false, status: 'amount_mismatch' });
    expect(T().transaction[0].status).toBe('pending');
    expect(T().ledgerJournal).toHaveLength(0);
  });

  it('a top-up: the rider is credited in full and a fee Hubtel kept is Borla\'s expense', async () => {
    T().transaction.push({
      id: 't2', reference: 'BKTOP1', clientReference: 'BKTOP1', type: 'TOPUP', status: 'pending',
      amount: 20, amountPesewas: 2000, userId: RIDER, createdAt: new Date(),
    });
    paid({ amount: 20, charges: 0.39, amountAfterCharges: 19.61 });
    expect(await paymentServices.syncTransactionStatus('BKTOP1')).toMatchObject({ success: true });
    expect(db.__balance(acc.rider(RIDER, ACCOUNT.operatingAvailable.code))).toBe(2_000);
    expect(provider()).toBe(1_961);
    expect(feeExpense()).toBe(39);
  });

  it('postMomoReceived keeps the journal balanced with and without a fee', async () => {
    await moneyPostings.postMomoReceived(db, {
      bookingId: BOOKING, customerId: USER, transactionId: 'x1', amountPesewas: 4_000, feePesewas: 78,
    });
    await moneyPostings.postMomoReceived(db, {
      bookingId: BOOKING, customerId: USER, transactionId: 'x2', amountPesewas: 4_000, feePesewas: 0,
    });
    expect(held()).toBe(8_000);
    expect(provider() + feeExpense()).toBe(8_000);
    expect(feeExpense()).toBe(78);
  });
});
