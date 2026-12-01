import { Router } from 'express';
import multer from 'multer';
import { paymentControllers } from './payment.controller';
import auth from '../../middleware/auth';
import { ADMIN_ROLES, MONEY_ADMIN_ROLES, USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { paymentValidations } from './payment.validation';
import { noteHubtelCallbackSource } from './hubtel.callbackSource';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { requirePermission } from '../access/access.middleware';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { getProviderBalances } from './hubtel.balance';
import { hubtelCallbackRefs, callbackRecentlyChecked } from './payment.callback';
import {
  confirmProviderTransfers,
  executeProviderTransfer,
  isTransferReference,
  listProviderTransfers,
} from './hubtel.transfer';
import prisma from '../../shared/prisma';

// P1-MON-HUB2 (CD-117): Collection -> Disbursement transfer. Prepared with
// POST /approvals (type `provider.transfer`, amountPesewas = the transfer);
// maker-checker, no self-approval.
registerApprovalExecutor('provider.transfer', executeProviderTransfer);

const router = Router();
const upload = multer();

router.get(
  '/history',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(paymentValidations.paymentHistoryZodSchema),
  paymentControllers.getMyPaymentHistory,
);

router.post(
  '/initiate',
  upload.none(),
  auth(USER_ROLE.user, USER_ROLE.institute),
  paymentControllers.initiatePayment,
);

/**
 * HUBTEL CALLBACKS (Public)
 * Hubtel hits these from their servers.
 * Do NOT add auth() middleware here.
 */
router.post(
  '/booking-callback',
  noteHubtelCallbackSource('payments/booking-callback'),
  paymentControllers.handleBookingCallback,
);

// Staff-only (K3). Finance roles and maker-checker come later (CD-15, CD-42).
router.post(
  '/refund/initiate',
  auth(...MONEY_ADMIN_ROLES),
  upload.none(),
  paymentControllers.initiateRefund,
);

// P1-MON-HUB2: Hubtel account balances (read-only; Finance and the Founder).
router.get(
  '/provider-balance',
  requirePermission('finance.reports:view'),
  catchAsync(async (_req, res) => {
    sendResponse(res, {
      statusCode: 200,
      success: true,
      message: 'Hubtel balances',
      data: await getProviderBalances(),
    });
  }),
);

// P1-MON-HUB2: Collection -> Disbursement transfers (read-only list).
router.get(
  '/provider-transfers',
  requirePermission('finance.reports:view'),
  catchAsync(async (req, res) => {
    sendResponse(res, {
      statusCode: 200,
      success: true,
      message: 'Hubtel transfers',
      data: await listProviderTransfers(Number(req.query.limit) || 50),
    });
  }),
);

// P1-MON-HUB2: transfer callback (public). The body is not trusted: it only
// names a transfer of ours whose status is then re-read from Hubtel.
router.post(
  '/transfer-callback',
  noteHubtelCallbackSource('payments/transfer-callback'),
  catchAsync(async (req, res) => {
    const ref = hubtelCallbackRefs(req.body).clientReference;
    if (isTransferReference(ref)) {
      const known = await prisma.providerTransfer.findFirst({ where: { id: ref, status: 'pending' }, select: { id: true } });
      if (known && !callbackRecentlyChecked(ref)) {
        await confirmProviderTransfers(ref).catch(error =>
          console.error('Transfer confirmation failed:', (error as Error)?.name),
        );
      }
    }
    res.sendStatus(200);
  }),
);

// Refund API callback and, since P1-MON-HUB, the Send Money callback of a
// refund payout (reference `RFD...`).
router.post(
  '/refund-callback',
  noteHubtelCallbackSource('payments/refund-callback'),
  paymentControllers.handleRefundCallback,
);

router.post(
  '/initiate/cash',
  upload.none(),
  auth(USER_ROLE.user, USER_ROLE.institute),
  paymentControllers.initiateBookingPaymentCash,
);

/**
 * Manual Status Verification (User-Triggered)
 * Path: /api/v1/payments/verify/:clientReference
 */
router.get(
  '/verify/:clientReference',
  // SEC-FIX-7: owner, or staff who may view payments (checked in the controller).
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider, ...ADMIN_ROLES),
  paymentControllers.verifyPaymentStatus,
);

export const paymentRoutes = router;
