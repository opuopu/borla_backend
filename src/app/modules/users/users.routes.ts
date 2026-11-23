import { Router } from 'express';

import auth from '../../middleware/auth';
import parseData from '../../middleware/parseData';
import { ADMIN_ROLES, USER_ROLE } from './user.constants';
import { userController } from './user.controller';
import validateRequest from '../../middleware/validateRequest';
import { userValidation } from './user.validation';
import fileUpload, { fileUploadMulti } from '../../middleware/fileUpload';
import path from 'path';
import { requirePermissionIfProfiled } from '../access/access.middleware';
import { guardUserTarget } from './user.rank';
import { userPhoneRevealRoute } from '../person360/person360.route';

const router = Router();

const upload = fileUpload(
  path.join(process.cwd(), 'public', 'uploads', 'profile-pictures'),
);

// Multi-destination upload for profile picture and Ghana cards
const multiUpload = fileUploadMulti({
  profilePicture: path.join(
    process.cwd(),
    'public',
    'uploads',
    'profile-pictures',
  ),
  ghanaCardId: path.join(process.cwd(), 'public', 'uploads', 'ghana-cards'),
});

// All specific paths MUST come before dynamic /:id routes

// Staff-only: customers and riders sign up through /auth (K5).
// auth runs before the upload so anonymous files are never written.
router.post(
  '/',
  auth(...ADMIN_ROLES),
  upload.single('profilePicture'),
  parseData(),
  validateRequest(userValidation.createUserZodSchema),
  userController.createUser,
);

router.get(
  '/',
  auth(USER_ROLE.admin, USER_ROLE.sub_admin, USER_ROLE.super_admin),
  userController.getAllUser,
);

router.get(
  '/my-profile',
  auth(
    USER_ROLE.admin,
    USER_ROLE.sub_admin,
    USER_ROLE.super_admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  userController.getMyProfile,
);

router.patch(
  '/update-my-profile',
  auth(
    USER_ROLE.admin,
    USER_ROLE.sub_admin,
    USER_ROLE.super_admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  multiUpload.fields([
    { name: 'profilePicture', maxCount: 1 },
    { name: 'ghanaCardId', maxCount: 5 }, // Allow up to 5 Ghana card images
  ]),
  parseData(),
  validateRequest(userValidation.updateMyProfileZodSchema),
  userController.updateMyProfile,
);

router.delete(
  '/delete-my-account',
  auth(
    USER_ROLE.admin,
    USER_ROLE.sub_admin,
    USER_ROLE.super_admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  userController.deleteMYAccount,
);

router.patch(
  '/toggle-my-status',
  auth(
    USER_ROLE.admin,
    USER_ROLE.sub_admin,
    USER_ROLE.super_admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  userController.toggleMyStatus,
);

router.patch(
  '/update-my-location',
  upload.none(),
  auth(
    USER_ROLE.admin,
    USER_ROLE.sub_admin,
    USER_ROLE.super_admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  parseData(),
  validateRequest(userValidation.updateLocationZodSchema),
  userController.updateMyLocation,
);

// Admin: Toggle user account status (active/blocked)
router.patch(
  '/:id/toggle-status',
  auth(USER_ROLE.admin, USER_ROLE.sub_admin, USER_ROLE.super_admin),
  requirePermissionIfProfiled('admin.staff:do'),
  guardUserTarget,
  userController.toggleAccountStatus,
);

// P2-CX-2 (CD-85): reason-logged, audited phone reveal (customers and riders).
router.post('/:id/reveal-phone', ...userPhoneRevealRoute);

// Dynamic parameter routes come LAST
// Staff-only (K5): the dashboard uses it; the mobile app does not.
router.get('/:id', auth(...ADMIN_ROLES), userController.getUserById);

router.patch(
  '/:id',
  auth(USER_ROLE.admin, USER_ROLE.sub_admin, USER_ROLE.super_admin),
  guardUserTarget,
  multiUpload.fields([
    { name: 'profilePicture', maxCount: 1 },
    { name: 'ghanaCardId', maxCount: 5 },
  ]),
  parseData(),
  validateRequest(userValidation.updateUserByStaffZodSchema),
  userController.updateUser,
);

router.delete(
  '/:id',
  auth(USER_ROLE.admin, USER_ROLE.sub_admin, USER_ROLE.super_admin),
  requirePermissionIfProfiled('admin.staff:do'),
  guardUserTarget,
  userController.deleteUser,
);

export const userRoutes = router;
