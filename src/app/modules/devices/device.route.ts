import { Router } from 'express';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { USER_ROLE } from '../users/user.constants';
import { deviceValidation } from './device.validation';
import { deviceController } from './device.controller';

const router = Router();

// Any signed-in role (customers, riders, staff apps).
const anyRole = auth(
  USER_ROLE.admin,
  USER_ROLE.sub_admin,
  USER_ROLE.super_admin,
  USER_ROLE.user,
  USER_ROLE.institute,
  USER_ROLE.rider,
);

router.post(
  '/',
  anyRole,
  validateRequest(deviceValidation.registerDevice),
  deviceController.registerDevice,
);

router.delete(
  '/',
  anyRole,
  validateRequest(deviceValidation.unregisterDevice),
  deviceController.unregisterDevice,
);

export const deviceRoutes = router;
