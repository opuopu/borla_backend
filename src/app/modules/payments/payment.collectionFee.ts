// P1-MON-HUB6 (CD-48, owner 2026-12-01): who bore Hubtel's fee on a
// collection, read from the Transaction Status Check only (never a callback).
//
// Hubtel reports `amount`, `charges` and `amountAfterCharges` (GHS).
// - Business pays (the sandbox: amount 1.00, charges 0.02, amountAfterCharges
//   0.98): Hubtel keeps the fee out of what Borla receives. The shortfall
//   against the amount we charged is Borla's provider fee expense.
// - Consumer pays (Hubtel's fee page: the fee is added to the principal): the
//   customer pays the fee on top, Borla receives the full amount we charged
//   and NO fee is Borla's expense.
//
// The job price, commission and tax are never read or changed here: the
// amount credited is always the amount we charged (`expectedPesewas`).

export type CollectionActuals =
  | {
      ok: true;
      /** Borla's provider fee expense for this collection (0 when the customer paid the fee). */
      feePesewas: number;
      /** Fee the customer paid on top (never Borla's money, never posted). */
      customerPaidFeePesewas: number;
      /**
       * True when `amountAfterCharges` shows a shortfall that is not the
       * reported `charges`: the reported charges are posted and Finance is
       * alerted (the record does not explain itself).
       */
      feeUnclear: boolean;
    }
  | { ok: false; reason: 'AMOUNT_NOT_CONFIRMED' | 'AMOUNT_MISMATCH' };

/**
 * Decides whether a `Paid` collection settles and what fee Borla bore.
 * `null` = the field is absent or unreadable.
 *
 * Settles (fail closed otherwise) when:
 * - `amount` is the amount we charged. Borla's fee is then the shortfall of
 *   `amountAfterCharges` against it (0 = the customer paid the fee). The
 *   shortfall must be the reported `charges`; if it is not, the reported
 *   charges are posted and `feeUnclear` is set (Finance alert), so a wrong
 *   `amountAfterCharges` can never book the whole payment as a fee. When
 *   `amountAfterCharges` is not reported, the reported `charges` are the fee
 *   (the reading used before P1-MON-HUB6);
 * - or the customer paid the fee on top: `amountAfterCharges` is the amount
 *   we charged AND `amount` is exactly that plus `charges`. Borla's fee is 0.
 */
export const collectionActuals = (p: {
  expectedPesewas: number;
  amountPesewas: number | null;
  chargesPesewas: number | null;
  afterChargesPesewas: number | null;
}): CollectionActuals => {
  const { expectedPesewas: expected, amountPesewas: amount, afterChargesPesewas: after } = p;
  if (amount === null) return { ok: false, reason: 'AMOUNT_NOT_CONFIRMED' };
  const charges = p.chargesPesewas !== null && p.chargesPesewas > 0 ? p.chargesPesewas : 0;
  if (amount === expected) {
    const reported = Math.min(charges, expected);
    if (after === null) return { ok: true, feePesewas: reported, customerPaidFeePesewas: 0, feeUnclear: false };
    // Borla received all of it: any fee was paid by the customer.
    if (after === expected) return { ok: true, feePesewas: 0, customerPaidFeePesewas: charges, feeUnclear: false };
    // Borla received less: the shortfall is the fee when Hubtel's charges say so.
    if (expected - after === reported) {
      return { ok: true, feePesewas: reported, customerPaidFeePesewas: 0, feeUnclear: false };
    }
    return { ok: true, feePesewas: reported, customerPaidFeePesewas: 0, feeUnclear: true };
  }
  if (after === expected && charges > 0 && amount === expected + charges) {
    return { ok: true, feePesewas: 0, customerPaidFeePesewas: charges, feeUnclear: false };
  }
  return { ok: false, reason: 'AMOUNT_MISMATCH' };
};
