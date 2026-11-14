import { Router } from 'express';
import validateRequest from '../../middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import { pricingControllers } from './pricing.controller';
import { pricingValidations } from './pricing.validation';

const router = Router();

router.get(
  '/workbench',
  requirePermission('pricing.tariff:view'),
  pricingControllers.workbench,
);
router.post(
  '/simulate',
  requirePermission('pricing.tariff:prepare'),
  validateRequest(pricingValidations.simulateZodSchema),
  pricingControllers.simulate,
);

export const pricingRoutes = router;
