// P1-MON-HUB6 (CD-118, owner 2026-12-01): who the Send Money fee is taken
// from, and what Hubtel really charged.
//
// Hubtel's fee page (https://explore.hubtel.com/legal/service-fees/) is the
// source of truth: the Send Money fee comes OUT of the principal. Borla bears
// that fee, so the rider or refunded customer must receive the full amount:
// with `payout.feeMode` = from_principal the `Amount` of the request is the
// payout grossed up by the fee estimate. `on_top` sends the payout itself
// (the sandbox: AmountDebited = Amount + Charges).
//
// Nothing here changes a business amount. The withdrawal hold, the refund
// payable and every amount the rider or customer sees stay the NET payout.
// The estimate only chooses the `Amount` of the request; the ledger posts the
// fee Hubtel reports (actuals).
import { isPayoutFeeMode, PAYOUT_FEE_MODE_DEFAULT, PayoutFeeMode, sendGrossUpPesewas } from '../../utils/hubtelFees';
import { getSetting } from '../settings/settings.service';
import { alertPayoutException } from './hubtel.sendMoney';

export type { PayoutFeeMode };

/**
 * The fee mode in force. A value that is not stored or not valid is the
 * default. A settings read that FAILS throws: the caller must not send, since
 * a guessed mode would over-pay or short-pay the recipient by the fee.
 */
export const payoutFeeMode = async (): Promise<PayoutFeeMode> => {
  const v: unknown = await getSetting('payout.feeMode' as never);
  return isPayoutFeeMode(v) ? v : PAYOUT_FEE_MODE_DEFAULT;
};

/** The `Amount` to put in a Send Money request so that `netPesewas` arrives. */
export const payoutSendPesewasFor = (mode: PayoutFeeMode, netPesewas: number, channel?: string | null) =>
  mode === 'from_principal' ? sendGrossUpPesewas(channel, netPesewas).grossPesewas : netPesewas;

/** Reads the mode once and returns the request `Amount` for one payout. Throws when the mode cannot be read. */
export const payoutSendPesewas = async (netPesewas: number, channel?: string | null) =>
  payoutSendPesewasFor(await payoutFeeMode(), netPesewas, channel);

/**
 * The `Amount` that was sent for a stored payout: the stored value when it is
 * a plausible one (never below the payout), else the payout itself (rows from
 * before P1-MON-HUB6 and on_top sends).
 */
export const sentPesewasOf = (netPesewas: number, storedSentPesewas: number | null | undefined) =>
  typeof storedSentPesewas === 'number' && Number.isSafeInteger(storedSentPesewas) && storedSentPesewas > netPesewas
    ? storedSentPesewas
    : netPesewas;

export type PayoutActuals = {
  /** Taken from the Disbursement balance for this payout. */
  debitedPesewas: number;
  /** Borla's cost above the payout: posted to the provider fee expense. */
  feePesewas: number;
  /** Best reading of what reached the recipient; null = Hubtel reported no charges, so it is not known. */
  receivedPesewas: number | null;
  /** received - payout: below zero = short-paid, above = over-paid; null = not known. */
  recipientDiffPesewas: number | null;
  /** True when Finance must look (recipient not paid the payout, or an unexpected debit). */
  mismatch: boolean;
};

/**
 * What a paid Send Money cost and delivered, from Hubtel's status record.
 *
 * - `sentPesewas` = the `Amount` of our request (above the payout = the fee
 *   was meant to come out of the principal).
 * - `chargesPesewas` = Hubtel's `Fees` / `Charges` (0 = not reported).
 * - `debitedPesewas` = Hubtel's `AmountDebited`, when the record carries it.
 *
 * With `AmountDebited`: it is the debit, and the recipient got it less the
 * charges. Without it the debit follows the way the request was sent: fee out
 * of the principal = the `Amount`; fee on top = `Amount` + charges.
 * The fee expense is the debit less the payout, so the journal credits the
 * provider account with exactly what Hubtel took.
 *
 * Mismatch (Finance alert):
 * - the recipient's amount is known and is not the payout. One pesewa over on
 *   a grossed-up payout is tolerated: Hubtel's percent rounding is not
 *   published and the gross-up assumes the recipient's worst case;
 * - the debit is below the payout;
 * - no charges were reported and `AmountDebited` is not the amount sent.
 * Charges that are simply not reported are NOT a mismatch on their own.
 */
export const payoutActuals = (p: {
  netPesewas: number;
  sentPesewas: number;
  chargesPesewas: number;
  debitedPesewas?: number | null;
}): PayoutActuals => {
  const charges = Math.max(0, p.chargesPesewas);
  const chargesKnown = charges > 0;
  const fromPrincipal = p.sentPesewas > p.netPesewas;
  const hasDebit = typeof p.debitedPesewas === 'number' && Number.isSafeInteger(p.debitedPesewas) && p.debitedPesewas > 0;
  const debitedPesewas = hasDebit
    ? (p.debitedPesewas as number)
    : fromPrincipal
      ? p.sentPesewas
      : p.sentPesewas + charges;
  let receivedPesewas: number | null;
  if (hasDebit) receivedPesewas = chargesKnown ? Math.max(0, debitedPesewas - charges) : null;
  else if (fromPrincipal) receivedPesewas = chargesKnown ? Math.max(0, p.sentPesewas - charges) : null;
  else receivedPesewas = p.sentPesewas;
  const recipientDiffPesewas = receivedPesewas === null ? null : receivedPesewas - p.netPesewas;
  const recipientOff =
    recipientDiffPesewas !== null && recipientDiffPesewas !== 0 && !(fromPrincipal && recipientDiffPesewas === 1);
  return {
    debitedPesewas,
    feePesewas: Math.max(0, debitedPesewas - p.netPesewas),
    receivedPesewas,
    recipientDiffPesewas,
    mismatch: recipientOff || debitedPesewas < p.netPesewas || (hasDebit && !chargesKnown && debitedPesewas !== p.sentPesewas),
  };
};

/**
 * Finance alert (Founders are told; never throws) when the actuals say the
 * recipient may not have received exactly the payout. Nothing is corrected
 * here: a correction is a reversal journal after Finance checks the statement.
 */
export const alertPayoutActualsMismatch = async (
  kind: 'withdrawal' | 'bonus' | 'refund',
  reference: string,
  p: { netPesewas: number; sentPesewas: number; chargesPesewas: number },
  actuals: PayoutActuals,
) => {
  if (!actuals.mismatch) return;
  const short = (actuals.recipientDiffPesewas ?? 0) < 0 || actuals.debitedPesewas < p.netPesewas;
  await alertPayoutException(
    short ? 'PAYOUT_RECIPIENT_SHORT_PAID' : 'PAYOUT_FEE_ACTUALS_MISMATCH',
    `fee-actuals:${reference}`,
    {
      title: short ? 'A payout may have been short-paid' : 'A payout may have been over-paid or over-charged',
      message:
        'Hubtel\'s charges for this payout are not the fee that was expected, so the recipient may not have received exactly the payout amount. The ledger shows what Hubtel took. Check the Hubtel statement; if the fee mode is wrong for this account change payout.feeMode.',
      data: {
        kind,
        clientReference: reference,
        payoutPesewas: p.netPesewas,
        sentPesewas: p.sentPesewas,
        chargesPesewas: p.chargesPesewas,
        debitedPesewas: actuals.debitedPesewas,
        receivedPesewas: actuals.receivedPesewas,
        recipientDiffPesewas: actuals.recipientDiffPesewas,
      },
    },
  );
};
