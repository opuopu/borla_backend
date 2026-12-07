import express from 'express';
import validateRequest from 'app/middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import { growthControllers } from './growth.controller';
import { growthValidations } from './bd.validation';

// BO-3 (CD-132): retention analytics (read-only) and the Business Development register.
const router = express.Router();

const retentionView = requirePermission('growth.retention:view');
const bdView = requirePermission('growth.bd:view');
const bdDo = requirePermission('growth.bd:do');

router.get(
  '/retention/summary',
  retentionView,
  validateRequest(growthValidations.retentionQueryZodSchema),
  growthControllers.retentionSummary,
);
router.get(
  '/retention/cohorts',
  retentionView,
  validateRequest(growthValidations.retentionQueryZodSchema),
  growthControllers.retentionCohorts,
);
router.get(
  '/retention/recovery',
  retentionView,
  validateRequest(growthValidations.retentionQueryZodSchema),
  growthControllers.retentionRecovery,
);

router.get(
  '/bd/opportunities/summary',
  bdView,
  validateRequest(growthValidations.summaryZodSchema),
  growthControllers.opportunitySummary,
);
router.get(
  '/bd/opportunities',
  bdView,
  validateRequest(growthValidations.listZodSchema),
  growthControllers.listOpportunities,
);
router.post(
  '/bd/opportunities',
  bdDo,
  validateRequest(growthValidations.createZodSchema),
  growthControllers.createOpportunity,
);
router.get(
  '/bd/opportunities/:id',
  bdView,
  validateRequest(growthValidations.idZodSchema),
  growthControllers.getOpportunity,
);
router.patch(
  '/bd/opportunities/:id',
  bdDo,
  validateRequest(growthValidations.updateZodSchema),
  growthControllers.updateOpportunity,
);
router.post(
  '/bd/opportunities/:id/stage',
  bdDo,
  validateRequest(growthValidations.stageZodSchema),
  growthControllers.changeOpportunityStage,
);
router.post(
  '/bd/opportunities/:id/reveal-phone',
  bdDo,
  validateRequest(growthValidations.revealZodSchema),
  growthControllers.revealOpportunityContact,
);

export const growthRoutes = router;
