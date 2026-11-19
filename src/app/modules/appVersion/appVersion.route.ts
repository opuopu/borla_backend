import { Router } from 'express';
import validateRequest from '../../middleware/validateRequest';
import { appVersionValidation } from './appVersion.validation';
import { appVersionController } from './appVersion.controller';

const router = Router();

// Public: no auth, no user data.
router.get(
  '/version',
  validateRequest(appVersionValidation.getVersion),
  appVersionController.getVersion,
);

export const appVersionRoutes = router;
