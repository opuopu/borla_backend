import { Router } from 'express';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { ADMIN_ROLES } from '../users/user.constants';
import { SETTINGS_WRITER_ROLES } from './settings.constants';
import { settingsControllers } from './settings.controller';
import { settingsValidations } from './settings.validation';

const router = Router();

router.get(
  '/',
  auth(...ADMIN_ROLES),
  validateRequest(settingsValidations.zoneQueryZodSchema),
  settingsControllers.listSettings,
);
router.get(
  '/:key/history',
  auth(...ADMIN_ROLES),
  validateRequest(settingsValidations.zoneQueryZodSchema),
  settingsControllers.getHistory,
);
router.post(
  '/:key',
  auth(...SETTINGS_WRITER_ROLES),
  validateRequest(settingsValidations.publishSettingZodSchema),
  settingsControllers.publishSetting,
);

export const settingsRoutes = router;
