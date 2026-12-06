import { Router } from 'express';
import multer from 'multer';
import { authControllers } from './auth.controller';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { authValidations } from './auth.validation';
import fileUpload from '../../middleware/fileUpload';
import parseData from '../../middleware/parseData';
import extractFilePaths from '../../middleware/extractFilePaths';
import {
  resetRequestEmailLimiter,
  resetRequestIpLimiter,
} from '../../middleware/security';

import { twoFactorRoutes } from './twofactor.route';
import { twoFactorValidations } from './twofactor.validation';

const router = Router();
const upload = multer();

router.post(
  '/signup',
  fileUpload('public/uploads/ghana-cards', [
    'tricycleLicense',
    'sanitationPermit',
  ]).fields([
    { name: 'ghanaCardId', maxCount: 5 },
    { name: 'tricycleLicense', maxCount: 1 },
    { name: 'sanitationPermit', maxCount: 1 },
  ]),
  parseData(),
  extractFilePaths(),
  validateRequest(authValidations.signupZodSchema),
  authControllers.signup,
);

router.post(
  '/login',
  upload.none(),
  validateRequest(authValidations.loginZodSchema),
  authControllers.login,
);

router.post(
  '/google',
  upload.none(),
  validateRequest(authValidations.googleAuthZodSchema),
  authControllers.registerWithGoogle,
);

router.post(
  '/apple',
  upload.none(),
  validateRequest(authValidations.appleAuthZodSchema),
  authControllers.registerWithApple,
);

router.post(
  '/2fa/verify',
  validateRequest(twoFactorValidations.verifyZodSchema),
  authControllers.verifyTwoFactor,
);
router.use('/2fa', twoFactorRoutes);

router.post(
  '/change-temporary-password',
  validateRequest(authValidations.changeTemporaryPasswordZodSchema),
  authControllers.changeTemporaryPassword,
);

router.post(
  '/refresh-token',
  validateRequest(authValidations.refreshTokenZodSchema),
  authControllers.refreshToken,
);

router.post(
  '/logout',
  auth(
    USER_ROLE.super_admin,
    USER_ROLE.sub_admin,
    USER_ROLE.admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  authControllers.logout,
);

router.patch(
  '/change-password',
  upload.none(),
  auth(
    USER_ROLE.super_admin,
    USER_ROLE.sub_admin,
    USER_ROLE.admin,
    USER_ROLE.user,
    USER_ROLE.institute,
    USER_ROLE.rider,
  ),
  validateRequest(authValidations.changePasswordZodSchema),
  authControllers.changePassword,
);

router.patch(
  '/forgot-password',
  resetRequestIpLimiter,
  upload.none(),
  validateRequest(authValidations.forgotPasswordZodSchema),
  // K32: after validation, which normalises the email.
  resetRequestEmailLimiter,
  authControllers.forgotPassword,
);

router.patch(
  '/reset-password',
  upload.none(),
  validateRequest(authValidations.resetPasswordZodSchema),
  authControllers.resetPassword,
);

export const authRoutes = router;
