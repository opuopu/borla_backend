import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { USER_ROLE } from '../users/user.constants';
import { placesValidation } from './places.validation';
import { placesController } from './places.controller';
import { getRequestId } from '../../utils/requestContext';

const router = Router();

// Any signed-in role.
const anyRole = auth(
  USER_ROLE.admin,
  USER_ROLE.sub_admin,
  USER_ROLE.super_admin,
  USER_ROLE.user,
  USER_ROLE.institute,
  USER_ROLE.rider,
);

// About 60 lookups a minute per signed-in user (in-memory, per pod).
const perUserLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: req => String(req.user?.userId ?? 'anonymous'),
  message: () => ({
    success: false,
    message: 'Too many requests, slow down',
    requestId: getRequestId(),
  }),
});

router.get(
  '/autocomplete',
  anyRole,
  perUserLimit,
  validateRequest(placesValidation.autocomplete),
  placesController.autocomplete,
);

router.get(
  '/details/:placeId',
  anyRole,
  perUserLimit,
  validateRequest(placesValidation.details),
  placesController.details,
);

export const placesRoutes = router;
