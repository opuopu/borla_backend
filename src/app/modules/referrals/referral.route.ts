import { Router } from 'express';
import auth from 'app/middleware/auth';
import validateRequest from 'app/middleware/validateRequest';
import { USER_ROLE } from '../users/user.constants';
import { referralControllers } from './referral.controller';
import { referralValidations, referralAdminValidations } from './referral.validation';
import { requirePermission } from '../access/access.middleware';

const router = Router();

router.get(
  '/history',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  validateRequest(referralValidations.referralHistoryQueryZodSchema),
  referralControllers.getMyReferralHistory,
);

router.get(
  '/admin',
  requirePermission('growth.campaigns:view'),
  validateRequest(referralAdminValidations.referralAdminQueryZodSchema),
  referralControllers.listReferralsForAdmin,
);

export const referralRoutes = router;
