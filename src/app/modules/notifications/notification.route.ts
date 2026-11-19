import { Router } from 'express';
import auth from 'app/middleware/auth';
import validateRequest from 'app/middleware/validateRequest';
import { notificationController } from './notification.controller';
import { notificationValidation } from './notification.validation';

const router = Router();

router.get(
  '/my',
  auth('user', 'institute', 'rider', 'admin', 'sub_admin', 'super_admin'),
  validateRequest(notificationValidation.getNotificationsZodSchema),
  notificationController.getMyNotifications,
);

router.patch(
  '/read-all',
  auth('user', 'institute', 'rider', 'admin', 'sub_admin', 'super_admin'),
  notificationController.markAllNotificationsAsRead,
);

router.patch(
  '/:id/read',
  auth('user', 'institute', 'rider', 'admin', 'sub_admin', 'super_admin'),
  validateRequest(notificationValidation.notificationIdZodSchema),
  notificationController.markNotificationAsRead,
);

export const notificationRoutes = router;
