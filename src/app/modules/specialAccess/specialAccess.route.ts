import { Router } from 'express';
import multer from 'multer';
import auth from 'app/middleware/auth';
import validateRequest from 'app/middleware/validateRequest';
import {
  requirePermission,
  requireTwoFactorSession,
} from '../access/access.middleware';
import { specialAccessController } from './specialAccess.controller';
import { specialAccessValidation } from './specialAccess.validation';

const router = Router();
const upload = multer();

// SEC-FIX-4 (b): special-access accounts are staff accounts with a fixed
// password, so managing them needs the staff-admin permission and a 2FA
// session on top of the legacy role check.
const staffAdminGuard = [requirePermission('admin.staff:do'), requireTwoFactorSession];

router.post(
  '/',
  upload.none(),
  ...staffAdminGuard,
  auth('admin', 'super_admin'),
  validateRequest(specialAccessValidation.createSpecialAccessUserZodSchema),
  specialAccessController.createSpecialAccessUser,
);

router.get(
  '/',
  ...staffAdminGuard,
  auth('admin', 'super_admin', 'sub_admin'),
  validateRequest(specialAccessValidation.getSpecialAccessUsersZodSchema),
  specialAccessController.getSpecialAccessUsers,
);

router.delete(
  '/:id',
  ...staffAdminGuard,
  auth('admin', 'super_admin'),
  specialAccessController.deleteSpecialAccessUser,
);

export const specialAccessRoutes = router;
