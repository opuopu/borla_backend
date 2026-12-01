import { hubtelEnv } from '../../utils/hubtel';
import { Request, Response } from 'express';
import catchAsync from 'app/utils/catchAsync';
import prisma from 'app/shared/prisma';
import config from 'app/config';

const renderBookingSuccessPage = catchAsync(
  async (req: Request, res: Response) => {
    const checkoutId = String(req.query.checkoutid || '');

    const transaction = checkoutId
      ? await prisma.transaction.findFirst({
          where: {
            checkoutId,
          },
          include: {
            booking: {
              select: {
                id: true,
                status: true,
                paymentMethod: true,
              },
            },
          },
        })
      : null;

    res.status(200).render('bookingSuccess', {
      checkoutId,
      clientUrl: config.client_Url || '/',
      transaction,
    });
  },
);

const renderBookingFailedPage = catchAsync(
  async (req: Request, res: Response) => {
    const checkoutId = String(req.query.checkoutid || '');
    const message = String(
      req.query.message || 'Payment was cancelled or failed.',
    );

    res.status(200).render('bookingFailed', {
      checkoutId,
      clientUrl: config.client_Url || '/',
      message,
    });
  },
);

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
};
