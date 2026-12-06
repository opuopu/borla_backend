import { hubtelEnv } from '../../utils/hubtel';
import { Request, Response } from 'express';
import catchAsync from 'app/utils/catchAsync';
import prisma from 'app/shared/prisma';
import {
  appReturnLink,
  returnPageCopy,
  ReturnOutcome,
  ReturnPageKind,
  safeCheckoutId,
} from './payment.pages';

// E2E-7: the pages Hubtel sends the customer to after the hosted checkout.
// The app's WebView normally closes on these URLs before they load; the page
// is what a browser shows otherwise. It states only what our own record says:
// nothing from the URL is trusted or echoed except a plain checkout id, and
// no amount or personal data is shown (the URL is not authenticated).
const storedStatusOf = async (checkoutId: string, kind: ReturnPageKind) => {
  if (!checkoutId) return null;
  const txn = await prisma.transaction.findFirst({
    where: { checkoutId, type: kind === 'wallet' ? 'TOPUP' : 'RIDE_PAYMENT' },
    select: { status: true },
  });
  return txn?.status ?? null;
};

const renderReturnPage = (kind: ReturnPageKind, outcome: ReturnOutcome) =>
  catchAsync(async (req: Request, res: Response) => {
    const checkoutId = safeCheckoutId(req.query.checkoutid ?? req.query.checkoutId);
    // A failed lookup must not break the page: it then says "confirming".
    const storedStatus = await storedStatusOf(checkoutId, kind).catch(() => null);
    res.set('Cache-Control', 'no-store');
    res.status(200).render('paymentReturn', {
      ...returnPageCopy(kind, outcome, storedStatus),
      reference: checkoutId,
      appLink: appReturnLink(),
    });
  });

const renderBookingSuccessPage = renderReturnPage('booking', 'returned');
const renderBookingFailedPage = renderReturnPage('booking', 'cancelled');
const renderWalletSuccessPage = renderReturnPage('wallet', 'returned');
const renderWalletFailedPage = renderReturnPage('wallet', 'cancelled');

/**
 * P1-MON-HUB: Hubtel sandbox certification (Workbench "exactly-once" check).
 * GET /hubtel/certification/orders/:reference -> { fulfilments, status }.
 * Sandbox only (404 in production), read-only, and it returns nothing but
 * the stored state of our own reference: no amount, no ids, no personal data.
 * `fulfilments` is how many times the order was settled: a transaction moves
 * to `success` at most once, so it is 1 or 0.
 */
const hubtelCertificationOrder = catchAsync(async (req: Request, res: Response) => {
  const reference = String(req.params.reference ?? '');
  if (hubtelEnv() !== 'sandbox' || !/^[A-Za-z0-9]{1,36}$/.test(reference)) {
    return res.status(404).json({ fulfilments: 0, status: 'not_found' });
  }
  const txn = await prisma.transaction.findUnique({
    where: { reference },
    select: { status: true },
  });
  if (!txn) return res.status(404).json({ fulfilments: 0, status: 'not_found' });
  const status = txn.status === 'success' ? 'paid' : txn.status === 'failed' ? 'failed' : 'pending';
  return res.status(200).json({ fulfilments: status === 'paid' ? 1 : 0, status });
});

export const paymentPagesControllers = {
  hubtelCertificationOrder,
  renderBookingSuccessPage,
  renderBookingFailedPage,
  renderWalletSuccessPage,
  renderWalletFailedPage,
};
