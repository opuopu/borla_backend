import { Router } from 'express';
import multer from 'multer';
import { riderVerificationControllers } from './riderVerification.controller';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { riderVerificationValidations } from './riderVerification.validation';
import { requirePermissionIfProfiled } from '../access/access.middleware';
import { riderVerificationPhoneRevealRoute } from '../person360/person360.route';

const router = Router();
const upload = multer();

// Get verification statistics (dashboard summary)
router.get(
  '/stats',
  auth(USER_ROLE.super_admin, USER_ROLE.admin),
  requirePermissionIfProfiled('riders.view:view'),
  riderVerificationControllers.getVerificationStats,
);

// Get all riders for verification (with filters)
router.get(
  '/',
  auth(USER_ROLE.super_admin, USER_ROLE.admin),
  requirePermissionIfProfiled('riders.view:view'),
  validateRequest(riderVerificationValidations.getRidersQueryZodSchema),
  riderVerificationControllers.getPendingRiders,
);

// Approve rider
router.patch(
  '/:id/approve',
  auth(USER_ROLE.super_admin, USER_ROLE.admin),
  requirePermissionIfProfiled('riders.onboard:do'),
  upload.none(),
  validateRequest(riderVerificationValidations.approveRiderZodSchema),
  riderVerificationControllers.approveRider,
);

// Reject rider
router.patch(
  '/:id/reject',
  auth(USER_ROLE.super_admin, USER_ROLE.admin),
  requirePermissionIfProfiled('riders.onboard:do'),
  riderVerificationControllers.rejectRider,
);

// P2-CX-2 (CD-85): reason-logged, audited phone reveal of the applicant.
router.post('/:id/reveal-phone', ...riderVerificationPhoneRevealRoute);

// Get single rider details
router.get(
  '/:id',
  auth(USER_ROLE.super_admin, USER_ROLE.admin),
  requirePermissionIfProfiled('riders.view:view'),
  riderVerificationControllers.getRiderById,
);

export const riderVerificationRoutes = router;
