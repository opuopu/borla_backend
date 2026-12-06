import { Router } from 'express';
import multer from 'multer';
import { walletControllers } from './wallet.controller';
import auth from '../../middleware/auth';
import { MONEY_ADMIN_ROLES, USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { walletValidations } from './wallet.validation';
import { noteHubtelCallbackSource } from '../payments/hubtel.callbackSource';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { executePayoutRelease } from './payout.sweep';
import { executePayoutNameReview } from './payout.verification';

// P1-MON-HUB (review): Finance release of a stuck withdrawal hold. Prepared
// with POST /approvals (type `payout.release`, payload { clientReference },
// amountPesewas = the withdrawal amount); maker-checker, no self-approval.
registerApprovalExecutor('payout.release', executePayoutRelease);
// P1-MON-HUB2: Finance accepts a payout wallet whose name does not match the
// rider (only needed when `payout.verification.mode` is `enforce`). Prepared
// with POST /approvals (type `payout.name_review`, payload { riderId, msisdn,
// channel }); the approval covers that number + network only.
registerApprovalExecutor('payout.name_review', executePayoutNameReview);

const router = Router();
const upload = multer();

// 1. RIDER ACTIONS (Protected: Requires Rider to be logged in)
// Route for adding funds to the app wallet
router.post(
  '/top-up',
  upload.none(),
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  validateRequest(walletValidations.topUp),
  walletControllers.topUp,
);

/**
 * HUBTEL CALLBACKS (Public)
 * Hubtel hits these from their servers.
 * Do NOT add auth() middleware here.
 */
router.post(
  '/receive-callback',
  noteHubtelCallbackSource('wallets/receive-callback'),
  upload.none(),
  walletControllers.handleTopUpCallback,
);

// Route for getting wallet balance
router.get(
  '/self',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  walletControllers.getWallet,
);

// MA-2y: channels, saved channel and limits the rider sees before a
// withdrawal or top-up (pesewas).
router.get(
  '/me/payout-options',
  auth(USER_ROLE.rider),
  walletControllers.getPayoutOptions,
);

// Route for Riders to withdraw earnings to MoMo
router.post(
  '/withdraw',
  upload.none(),
  auth(USER_ROLE.rider),
  walletValidations.withdrawChannel,
  walletControllers.withdraw,
);

// 2. HUBTEL CALLBACKS (Public: Hubtel hits these)
// These MUST match the PrimaryCallbackURL sent in the Hubtel request.
// (`/receive-callback` for top-ups is registered above.)
router.post(
  '/send-callback',
  noteHubtelCallbackSource('wallets/send-callback'),
  walletControllers.handleSendCallback,
);

// Route for assigning bonuses to Riders
router.post(
  '/assign-bonus',
  upload.none(),
  auth(USER_ROLE.admin),
  walletValidations.bonusIdempotencyKey,
  validateRequest(walletValidations.bonusSend),
  walletControllers.assignBonusToRider,
);

router.post(
  '/bonus-callback',
  noteHubtelCallbackSource('wallets/bonus-callback'),
  upload.none(),
  walletControllers.handleBonusCallback,
);

router.get(
  '/verify-withdrawal/:clientReference',
  // Was public (auth commented out): anyone could trigger a Hubtel status
  // sync that can change wallet balances. Staff only; the service has no
  // ownership check, so riders are not allowed (P0-SEC-7).
  auth(...MONEY_ADMIN_ROLES),
  walletControllers.verifyWithdrawalStatus,
);

export const walletRoutes = router;
