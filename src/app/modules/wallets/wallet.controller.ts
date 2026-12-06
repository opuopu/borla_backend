import { Request, Response } from 'express';
import { summariseProviderPayload } from '../../utils/safeLog';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { walletServices } from './wallet.service';
import { paymentServices } from '../payments/payment.service';
import { callbackRecentlyChecked, hubtelCallbackRefs } from '../payments/payment.callback';
import prisma from '../../shared/prisma';

// P1-MON-HUB: a payout callback's own code (4075 / 3050 can arrive here after
// an accepted 0001) is passed on only as a hint. The status check decides;
// the hint names the reason and raises the Founder alert once Hubtel's status
// reads failed.

// Public payout callbacks (withdrawal, bonus): the body only names a
// reference. It is checked with Hubtel only when it is one of OUR payouts that
// can still change (pending, or failed and possibly paid late), and at most
// once per reference every 10 s. Unknown references are ignored.
const checkPayoutCallback = async (body: unknown, label: string) => {
  const cb = hubtelCallbackRefs(body);
  const clientReference = cb.clientReference;
  if (typeof clientReference !== 'string' || !clientReference) return;
  const row = await prisma.transaction.findFirst({
    where: {
      reference: clientReference,
      type: { in: ['WITHDRAWAL', 'BONUS'] },
      status: { in: ['pending', 'failed'] },
    },
    select: { id: true },
  });
  if (!row) {
    console.error(`${label} callback for an unknown or settled reference ignored`);
    return;
  }
  if (callbackRecentlyChecked(clientReference)) return;
  await walletServices.syncWithdrawalOrBonusStatus(clientReference, {
    callbackResponseCode: cb.responseCode,
  });
};

// 1. Initiate Top Up (rider). Body validated on the route: `amountPesewas`.
// Optional Idempotency-Key header: a repeat returns the first intent.
const topUp = catchAsync(async (req: Request, res: Response) => {
  const { amountPesewas } = req.body as { amountPesewas: number };
  const idempotencyKey = req.get('Idempotency-Key') || undefined;
  const result = await walletServices.initiateRiderTopUp(
    req.user.userId,
    amountPesewas,
    idempotencyKey,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: result.duplicate ? 'Top-up already initiated' : 'Top-up initiated',
    data: result,
  });
});

const getPayoutOptions = catchAsync(async (req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Payout options retrieved successfully',
    data: await walletServices.getPayoutOptions(req.user.userId),
  });
});

const handleTopUpCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Top-up callback:', summariseProviderPayload(req.body));

  const cb = hubtelCallbackRefs(req.body);
  const clientReference = cb.clientReference;
  if (!clientReference) {
    console.error('Top-up callback without a ClientReference');
    return res.sendStatus(200);
  }

  // P0-MONEY-4 (K2): the callback is not signed (confirmed by Hubtel
  // 2026-11-14); whatever it reports, it only triggers a Transaction Status
  // Check. The top-up is credited (once) only when Hubtel confirms Paid for
  // the requested amount (paymentServices.syncTransactionStatus ->
  // walletServices.settleVerifiedTopUp).
  try {
    const verified = await paymentServices.syncTransactionStatus(clientReference, {
      fromCallback: true,
    });
    console.log('Top-up verification:', { status: verified.status, credited: verified.success });
  } catch (error) {
    console.error('Top-up verification failed:', (error as Error)?.name);
  }

  // Mandatory: Always return 200 to Hubtel
  res.sendStatus(200);
});

// 2. Initiate Withdrawal (Rider)
const withdraw = catchAsync(async (req: Request, res: Response) => {
  const { amount, channel } = req.body ?? {};
  const userId = req.user.userId;
  const idempotencyKey = req.get('Idempotency-Key') || undefined;
  const result = await walletServices.requestRiderWithdrawal(
    userId,
    amount,
    channel,
    idempotencyKey,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message:
      result.status === 'pending'
        ? 'Withdrawal is processing'
        : `Withdrawal ${result.status}`,
    data: result,
  });
});

// Withdrawal callback (public; Hubtel does not sign callbacks). The body is
// not trusted: the status is re-read from Hubtel's status API and settled
// with atomic pending -> success/failed transitions (P0-MONEY-1).
const handleSendCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Send callback:', summariseProviderPayload(req.body));
  try {
    await checkPayoutCallback(req.body, 'Send');
  } catch (error) {
    console.error('Withdrawal settle failed:', (error as Error)?.name);
  }
  res.sendStatus(200); // always 200 so Hubtel does not retry forever
});

const getWallet = catchAsync(async (req: Request, res: Response) => {
  const wallet = await walletServices.getWallet(req.user.userId);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Wallet balance retrieved successfully',
    data: wallet,
  });
});

const assignBonusToRider = catchAsync(async (req: Request, res: Response) => {
  const { riderId, amountPesewas, reason } = req.body;
  const response = await walletServices.assignBonusToRider(
    riderId,
    amountPesewas,
    reason,
    res.locals.idempotencyKey as string,
    req.user as { userId: string; role?: string },
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: response.duplicate
      ? 'Bonus already submitted for this key'
      : 'Bonus assigned successfully',
    data: response,
  });
});

const handleBonusCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Bonus callback:', summariseProviderPayload(req.body));

  // Hubtel does not sign callbacks (2026-11-14), so the body no longer sets
  // the status: like withdrawals, the bonus is re-read from the send-money
  // status API and moves pending -> success/failed once.
  try {
    await checkPayoutCallback(req.body, 'Bonus');
  } catch (error) {
    console.error('Bonus status check failed:', (error as Error)?.name);
  }

  res.sendStatus(200);
});

const verifyWithdrawalStatus = catchAsync(
  async (req: Request, res: Response) => {
    const { clientReference } = req.params;
    const result = await walletServices.syncWithdrawalOrBonusStatus(
      clientReference as string,
    );

    if (!result.success && result.status === 'error') {
      return sendResponse(res, {
        statusCode: httpStatus.BAD_REQUEST, // Or 404 based on your preference
        success: false,
        message: 'Hubtel status check failed',
        data: {
          hubtelMessage: result.message,
          hubtelCode: result.code,
        },
      });
    }

    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: result.success,
      message: result.success
        ? 'Sync complete'
        : 'Sync performed, transaction not found or pending.',
      data: result,
    });
  },
);

export const walletControllers = {
  topUp,
  withdraw,
  getWallet,
  getPayoutOptions,
  assignBonusToRider,
  handleTopUpCallback,
  handleSendCallback,
  handleBonusCallback,
  verifyWithdrawalStatus,
};
