import { Router } from 'express';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import { ADMIN_ROLES } from '../users/user.constants';
import {
  GOVERNANCE_CLASSES,
  TECHNICAL_PUBLISH_PERMISSION,
} from './settings.constants';
import { settingsControllers } from './settings.controller';
import { settingsValidations } from './settings.validation';
// Registers the approval executors for the governed setting classes.
import './settings.governance';

const router = Router();

// Reading is open to any staff member (values are not secret and every
// dashboard role needs them); changing is governed (P2-PRC-2).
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
// Governed keys: prepare a request for the checker (the class's maker
// permission is checked again in the service for the key's own class).
router.post(
  '/:key/propose',
  requirePermission(
    ...Object.values(GOVERNANCE_CLASSES).map(c => c.makerPermission),
  ),
  validateRequest(settingsValidations.proposeSettingZodSchema),
  settingsControllers.proposeSetting,
);
// Technical keys only; governed keys answer 409 APPROVAL_REQUIRED.
router.post(
  '/:key',
  requirePermission(TECHNICAL_PUBLISH_PERMISSION),
  settingsControllers.assertTechnicalKey,
  validateRequest(settingsValidations.publishSettingZodSchema),
  settingsControllers.publishSetting,
);

export const settingsRoutes = router;
