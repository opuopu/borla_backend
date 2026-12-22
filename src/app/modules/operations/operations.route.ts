import { Router } from 'express';
import { operationsControllers } from './operations.controller';
import validateRequest from 'app/middleware/validateRequest';
import { operationsValidations } from './operations.validation';
import auth from 'app/middleware/auth';
import { commandRangeZodSchema, operationsCommandControllers } from './operations.command';

const router = Router();

// Get complete operations dashboard (all data in one call)
router.get(
  '/dashboard',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getOperationsDashboard,
);

// Individual endpoints for specific data
router.get(
  '/pickups-per-hour',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getPickupsPerHour,
);

router.get(
  '/avg-pickup-time',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getAvgPickupTimeByDay,
);

router.get(
  '/completion-rate',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getCompletionRate,
);

router.get(
  '/zone-health',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getZoneHealth,
);

// AP-16a (BB-04): Rider and zone command, read only
router.get(
  '/command/riders',
  auth('admin', 'super_admin'),
  operationsCommandControllers.getRiders,
);

router.get(
  '/command/zones',
  auth('admin', 'super_admin'),
  validateRequest(commandRangeZodSchema),
  operationsCommandControllers.getZones,
);

router.get(
  '/command/heatmap',
  auth('admin', 'super_admin'),
  validateRequest(commandRangeZodSchema),
  operationsCommandControllers.getHeatmap,
);

// Pickup success rate by zone
router.get(
  '/pickup-success-rate',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.pickupSuccessRateZodSchema),
  operationsControllers.getPickupSuccessRate,
);

router.get(
  '/zones/:zoneId/pickup-success-rate',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.pickupSuccessRateZodSchema),
  operationsControllers.getPickupSuccessRate,
);

// Zone performance ranking
router.get(
  '/zone-ranking',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.rankingQueryZodSchema),
  operationsControllers.getZoneRanking,
);

// Top performing riders
router.get(
  '/top-riders',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.rankingQueryZodSchema),
  operationsControllers.getTopRiders,
);

router.get(
  '/zones/:zoneId/top-performing-riders',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.zoneTopPerformingRidersZodSchema),
  operationsControllers.getZoneTopPerformingRiders,
);

// Zone comparison (all zones revenue and pickups)
router.get(
  '/zone-comparison',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.dashboardQueryZodSchema),
  operationsControllers.getZoneComparison,
);

// Zone-specific endpoints
// Get zone details with KPIs
router.get(
  '/zones/:zoneId/details',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.zoneQueryZodSchema),
  operationsControllers.getZoneDetails,
);

// Get zone performance trends
router.get(
  '/zones/:zoneId/trends',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.zoneQueryZodSchema),
  operationsControllers.getZoneTrends,
);

// Get zone statistics (for fleet management)
router.get(
  '/zone-stats',
  auth('admin', 'super_admin'),
  operationsControllers.getZoneStats,
);

// Get riders list (for fleet management)
router.get(
  '/riders-list',
  auth('admin', 'super_admin'),
  validateRequest(operationsValidations.riderListQueryZodSchema),
  operationsControllers.getRidersList,
);

export const operationsRoutes = router;
