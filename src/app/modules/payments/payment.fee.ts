import { getSetting } from '../settings/settings.service';
import { percentOf } from '../../utils/money';

// MA-1y item 2 (CD-50, PROVISIONAL until Hubtel confirms the customer-bears-fee
// checkout): the customer pays the MoMo fee on top of the job price. This is a
// display estimate only. It is never sent to Hubtel (Hubtel adds its own fee at
// checkout) and never changes the job price, commission, rider share, ledger
// entries or revenue.

/** round half-up(pricePesewas x bp / 10000), integer pesewas (shared money helper). */
export const momoCustomerFeePesewas = (pricePesewas: number, basisPoints: number): number => {
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0) {
    throw new Error('basisPoints must be a non-negative integer');
  }
  return percentOf(pricePesewas, basisPoints);
};

export type CheckoutFigures = {
  pricePesewas: number;
  feePesewas: number;
  totalPesewas: number;
  feeProvisional: true;
  currency: 'GHS';
};

export const checkoutFigures = (pricePesewas: number, basisPoints: number): CheckoutFigures => {
  const feePesewas = momoCustomerFeePesewas(pricePesewas, basisPoints);
  return {
    pricePesewas,
    feePesewas,
    totalPesewas: pricePesewas + feePesewas,
    feeProvisional: true,
    currency: 'GHS',
  };
};

export const momoCustomerFeeBasisPoints = async (): Promise<number> =>
  (await getSetting('payments.momoCustomerFeeBasisPoints')) as number;
