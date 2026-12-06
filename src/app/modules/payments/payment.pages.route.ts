import { Router } from 'express';
import { apiRateLimiter } from '../../middleware/security';
import { paymentPagesControllers } from './payment.pages.controller';

const router = Router();

// E2E-7 (money review): the return pages are public and read one transaction
// by checkout id, so they share the API rate limit.
router.use(['/booking', '/wallet'], apiRateLimiter);

router.get(
  '/booking/success',
  paymentPagesControllers.renderBookingSuccessPage,
);
router.get('/booking/failed', paymentPagesControllers.renderBookingFailedPage);
// E2E-7: the wallet top-up checkout returns here (the pages were missing).
router.get('/wallet/success', paymentPagesControllers.renderWalletSuccessPage);
router.get('/wallet/failed', paymentPagesControllers.renderWalletFailedPage);

// P1-MON-HUB: Hubtel sandbox certification check (sandbox only, read-only).
router.get(
  '/hubtel/certification/orders/:reference',
  paymentPagesControllers.hubtelCertificationOrder,
);

export const paymentPagesRoutes = router;
