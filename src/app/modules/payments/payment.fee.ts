import { hubtelFeePesewas } from '../../utils/hubtelFees';

// MA-1y item 2 (CD-50): the customer pays the MoMo fee on top of the job
// price. This is a display estimate only. It is never sent to Hubtel (Hubtel
// adds its own fee at checkout) and never changes the job price, commission,
// rider share, ledger entries or revenue.
//
// P1-MON-HUB5: the estimate comes from Hubtel's published "Receive Money,
// consumer pays" table (`utils/hubtelFees.ts`) for the customer's channel.
// The channel is picked on Hubtel's checkout page, so it is usually not known
// here: an unknown channel uses the MTN table. The old setting
// `payments.momoCustomerFeeBasisPoints` is no longer read.

/** Estimated checkout fee in integer pesewas for `pricePesewas`. */
export const momoCustomerFeePesewas = (pricePesewas: number, channel?: string | null): number => {
  if (!Number.isSafeInteger(pricePesewas) || pricePesewas < 0) {
    throw new Error('price must be a non-negative integer number of pesewas');
  }
  return hubtelFeePesewas('receive_consumer', channel, pricePesewas);
};

export type CheckoutFigures = {
  pricePesewas: number;
  feePesewas: number;
  totalPesewas: number;
  /** Still an estimate: the real fee is the one Hubtel shows at checkout. */
  feeProvisional: true;
  currency: 'GHS';
};

export const checkoutFigures = (pricePesewas: number, channel?: string | null): CheckoutFigures => {
  const feePesewas = momoCustomerFeePesewas(pricePesewas, channel);
  return {
    pricePesewas,
    feePesewas,
    totalPesewas: pricePesewas + feePesewas,
    feeProvisional: true,
    currency: 'GHS',
  };
};
