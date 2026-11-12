import { Request, Response } from 'express';
import { summariseProviderPayload } from '../../utils/safeLog';
import prisma from 'app/shared/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { walletServices } from './wallet.service';
import { paymentServices } from '../payments/payment.service';

// 1. Initiate Top Up (Customer/Rider)
const topUp = catchAsync(async (req: Request, res: Response) => {
  const { amount, phoneNumber, channel } = req.body;
  const userId = req.user.userId;
  const checkoutUrl = await walletServices.initiateRiderTopUp(
    userId,
    amount,
    // req.user.phoneNumber,
    // phoneNumber,
    // channel,
  );
  console.log('Top-up initiated, checkoutUrl:', checkoutUrl);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Top-up initiated',
    data: { checkoutUrl },
  });
});

const handleTopUpCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Top-up callback:', summariseProviderPayload(req.body));

  const { ResponseCode, Data, Message } = req.body;
  const clientReference = Data?.ClientReference;
  console.log('clientReference:', clientReference);
  console.log('ResponseCode:', ResponseCode);
  console.log('Message:', Message);
  if (!clientReference) {
    console.error(
      'Callback received success but no ClientReference found in Data',
    );
    return res.sendStatus(200);
  }

  // P0-MONEY-4 (K2): the callback is not signed; it only triggers a
  // Transaction Status Check. The top-up is credited (once) only when Hubtel
  // confirms Paid for the requested amount (paymentServices.syncTransactionStatus
  // -> walletServices.settleVerifiedTopUp).
  if (ResponseCode === '0000') {
    try {
      const verified = await paymentServices.syncTransactionStatus(clientReference, {
        checkoutId: Data?.CheckoutId,
      });
      console.log('Top-up verification:', { status: verified.status, credited: verified.success });
    } catch (error) {
      console.error('Top-up verification failed:', (error as Error)?.name);
    }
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

// Withdrawal callback (public, unauthenticated until P0-MONEY-4). The body is
// not trusted: the status is re-read from Hubtel's status API and settled
// with atomic pending -> success/failed transitions (P0-MONEY-1).
const handleSendCallback = catchAsync(async (req: Request, res: Response) => {
  const clientReference = req.body?.Data?.ClientReference;
  console.log('Send callback:', summariseProviderPayload(req.body));
  if (typeof clientReference === 'string' && clientReference) {
    try {
      await walletServices.syncWithdrawalOrBonusStatus(clientReference);
    } catch (error) {
      console.error('Withdrawal settle failed:', (error as Error)?.name);
    }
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
  const { riderId, amount, reason } = req.body;
  const response = await walletServices.assignBonusToRider(
    riderId,
    amount,
    reason,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Bonus assigned successfully',
    data: response,
  });
});

const handleBonusCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Bonus callback:', summariseProviderPayload(req.body));

  const { ResponseCode, Data, Message } = req.body;
  const clientReference = Data?.ClientReference;

  console.log('clientReference:', clientReference);
  console.log('ResponseCode:', ResponseCode);
  console.log('Message:', Message);

  if (ResponseCode === '0000' && clientReference) {
    // Bonus successfully reached the rider's phone
    const transaction = await prisma.transaction.update({
      where: { reference: clientReference },
      data: { status: 'success' },
    });
    console.log(
      `Bonus successfully disbursed for ClientReference: ${clientReference}, Transaction ID: ${transaction.id}`,
    );
    console.log(`transaction: ${JSON.stringify(transaction, null, 2)}`);
    console.log(
      `Bonus successfully disbursed for reference: ${clientReference}`,
    );
  } else {
    // Log the failure reason (e.g., Network timeout, wrong number)
    console.warn(`Bonus disbursement failed [${ResponseCode}]: ${Message}`);
    if (clientReference) {
      const transaction = await prisma.transaction.update({
        where: { reference: clientReference },
        data: { status: 'failed' },
      });
      console.log(
        `Failed transaction logged: ${JSON.stringify(transaction, null, 2)}`,
      );
    }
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
  assignBonusToRider,
  // handleReceiveCallback,
  handleTopUpCallback,
  handleSendCallback,
  handleBonusCallback,
  verifyWithdrawalStatus,
};
