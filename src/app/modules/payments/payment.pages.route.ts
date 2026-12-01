import { Router } from 'express';
import { paymentPagesControllers } from './payment.pages.controller';

const router = Router();

router.get(
  '/booking/success',
  paymentPagesControllers.renderBookingSuccessPage,
);
router.get('/booking/failed', paymentPagesControllers.renderBookingFailedPage);

// P1-MON-HUB: Hubtel sandbox certification check (sandbox only, read-only).
router.get(
  '/hubtel/certification/orders/:reference',
  paymentPagesControllers.hubtelCertificationOrder,
);

export const paymentPagesRoutes = router;
