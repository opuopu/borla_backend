import { Router } from 'express';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { ADMIN_ROLES, USER_ROLE } from '../users/user.constants';
import { requirePermission } from '../access/access.middleware';
import { dispatchControllers } from './dispatch.controller';
import { dispatchValidations } from './dispatch.validation';

const router = Router();

// P1-DSP-1: rider state and eligibility. Staff routes are open to every
// back-office role until permissions exist (P1-FND-3).
router.get('/me/state', auth(USER_ROLE.rider), dispatchControllers.getMyState);
router.patch(
  '/me/state',
  auth(USER_ROLE.rider),
  validateRequest(dispatchValidations.setAvailabilityZodSchema),
  dispatchControllers.setMyState,
);
router.patch(
  '/me/vehicle-full',
  auth(USER_ROLE.rider),
  validateRequest(dispatchValidations.vehicleFullZodSchema),
  dispatchControllers.setMyVehicleFull,
);
router.get(
  '/riders/:id/state',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.idParamZodSchema),
  dispatchControllers.getRiderState,
);
router.get(
  '/bookings/:id/eligibility',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.idParamZodSchema),
  dispatchControllers.explainJobEligibility,
);

// AP-15d: manual dispatch = a targeted offer; the rider still accepts.
router.post(
  '/bookings/:id/manual-offer',
  requirePermission('jobs.assign:do'),
  validateRequest(dispatchValidations.manualOfferZodSchema),
  dispatchControllers.sendManualOffer,
);

// Staff job views for the Live Jobs screen (read-only).
router.get(
  '/jobs',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.listJobsZodSchema),
  dispatchControllers.listJobs,
);
router.get('/jobs/:ref', auth(...ADMIN_ROLES), dispatchControllers.getJob);
router.patch(
  '/jobs/:id/release',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.releaseRiderZodSchema),
  dispatchControllers.releaseJobRider,
);
router.get(
  '/bookings/:id/offers',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.idParamZodSchema),
  dispatchControllers.listJobOffers,
);

// P1-DSP-3: late rider and repeated drops.
router.patch(
  '/jobs/:id/eta',
  auth(USER_ROLE.rider),
  validateRequest(dispatchValidations.proposeEtaZodSchema),
  dispatchControllers.proposeJobEta,
);
router.patch(
  '/jobs/:id/eta/decision',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(dispatchValidations.decideEtaZodSchema),
  dispatchControllers.decideJobEta,
);
router.patch(
  '/jobs/:id/extend-eta',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.extendEtaZodSchema),
  dispatchControllers.extendJobEta,
);
router.patch(
  '/jobs/:id/resume',
  // CD-73: the authorising staff member must hold the dispatch permission.
  requirePermission('jobs.assign:do'),
  validateRequest(dispatchValidations.resumeZodSchema),
  dispatchControllers.resumeJob,
);
router.patch(
  '/jobs/:id/cancel-unassigned',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.releaseRiderZodSchema),
  dispatchControllers.cancelPausedJobUnassigned,
);
// P1-DSP-5: vehicle type drives the capacity limits (CD-49).
router.patch(
  '/riders/:id/vehicle',
  auth(...ADMIN_ROLES),
  validateRequest(dispatchValidations.vehicleTypeZodSchema),
  dispatchControllers.setRiderVehicle,
);

export const dispatchRoutes = router;
