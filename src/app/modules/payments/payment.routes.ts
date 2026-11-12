import { Router } from 'express';
import multer from 'multer';
import { paymentControllers } from './payment.controller';
import auth from '../../middleware/auth';
import { MONEY_ADMIN_ROLES, USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { paymentValidations } from './payment.validation';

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
router.post('/booking-callback', paymentControllers.handleBookingCallback);

// Staff-only (K3). Finance roles and maker-checker come later (CD-15, CD-42).
router.post(
  '/refund/initiate',
  auth(...MONEY_ADMIN_ROLES),
  upload.none(),
  paymentControllers.initiateRefund,
);

router.post('/refund-callback', paymentControllers.handleRefundCallback);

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
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  paymentControllers.verifyPaymentStatus,
);

export const paymentRoutes = router;
