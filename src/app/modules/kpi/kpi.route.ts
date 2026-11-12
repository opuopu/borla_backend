import { Router } from 'express';
import validateRequest from '../../middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import { kpiControllers } from './kpi.controller';
import { kpiValidations } from './kpi.validation';

const router = Router();

// AP-4: staff-only, read-only.
router.get(
  '/overview',
  requirePermission('reports.kpi:view'),
  validateRequest(kpiValidations.overviewZodSchema),
  kpiControllers.overview,
);
router.get(
  '/actions',
  requirePermission('reports.kpi:view'),
  validateRequest(kpiValidations.actionsZodSchema),
  kpiControllers.actions,
);

export const kpiRoutes = router;
