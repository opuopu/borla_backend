import prisma from '../../shared/prisma';

// E2E-9: what the customer actually paid for a MoMo job, for the receipt.
// The checkout fee shown before paying is an estimate (`payment.fee.ts`);
// the figure here is the one Hubtel's Transaction Status Check reported when
// the payment settled. Display only: nothing here is posted or changes the
// job price, commission, tax or rider share.

export type PaymentActual = {
  /** Job price charged (what Borla asked Hubtel to collect). */
  pricePesewas: number;
  /**
   * Fee the customer paid on top, as reported by Hubtel. Null = not recorded
   * (a payment settled before this was stored): the app shows no fee line.
   */
  feePesewas: number | null;
  /** Price plus the fee when the fee is known, else null. */
  totalPaidPesewas: number | null;
  /** Hubtel's `charges` exactly as reported, whoever bore them (null = not recorded). */
  hubtelChargesPesewas: number | null;
  /**
   * `customer` = the fee was added on top of the price; `business` = Hubtel
   * kept its charges out of Borla's share (the customer paid the price only).
   */
  feeBorneBy: 'customer' | 'business' | null;
  /** `mobilemoney` / `card` as Hubtel named it, when known. */
  paymentMethod: string | null;
  currency: 'GHS';
  source: 'hubtel_status_check';
};

type PaidRow = {
  checkoutId: string | null;
  hubtelId: string | null;
  amountPesewas: number | null;
  customerFeePesewas: number | null;
  providerChargesPesewas: number | null;
  providerPaymentMethod: string | null;
};

const wholePesewas = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Pure: the receipt figures of one settled collection row. */
export const paymentActualOf = (row: PaidRow | null): PaymentActual | null => {
  // A cash record has no Hubtel ids: it is not a Hubtel collection.
  if (!row || (!row.checkoutId && !row.hubtelId)) return null;
  if (!wholePesewas(row.amountPesewas)) return null;
  const fee = wholePesewas(row.customerFeePesewas) ? row.customerFeePesewas : null;
  const charges = wholePesewas(row.providerChargesPesewas) ? row.providerChargesPesewas : null;
  return {
    pricePesewas: row.amountPesewas,
    feePesewas: fee,
    totalPaidPesewas: fee === null ? null : row.amountPesewas + fee,
    hubtelChargesPesewas: charges,
    feeBorneBy: fee === null ? null : fee > 0 ? 'customer' : charges ? 'business' : null,
    paymentMethod: row.providerPaymentMethod ?? null,
    currency: 'GHS',
    source: 'hubtel_status_check',
  };
};

/** Receipt figures of a booking's settled MoMo payment, or null (cash, unpaid). */
export const bookingPaymentActual = async (bookingId: string): Promise<PaymentActual | null> =>
  paymentActualOf(
    await prisma.transaction.findFirst({
      where: { bookingId, type: 'RIDE_PAYMENT', status: 'success' },
      orderBy: { updatedAt: 'desc' },
      select: {
        checkoutId: true,
        hubtelId: true,
        amountPesewas: true,
        customerFeePesewas: true,
        providerChargesPesewas: true,
        providerPaymentMethod: true,
      },
    }),
  );
