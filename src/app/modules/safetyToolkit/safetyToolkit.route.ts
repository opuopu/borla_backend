import { Router } from 'express';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { safetyToolkitControllers as controllers } from './safetyToolkit.controller';
import { safetyToolkitValidations as validations } from './safetyToolkit.validation';

const router = Router();
const admins = ['admin', 'sub_admin', 'super_admin'];
router.get(
  '/',
  controllers.getAllSections,
);
router.post(
  '/',
  auth(...admins),
  validateRequest(validations.createSchema),
  controllers.createSection,
);
// MA-0s: a rider records that they accept the toolkit (idempotent).
router.post('/accept', auth('rider'), controllers.acceptToolkit);
router.patch(
  '/:sectionId',
  auth(...admins),
  validateRequest(validations.updateSchema),
  controllers.updateSection,
);
router.delete(
  '/:sectionId',
  auth(...admins),
  validateRequest(validations.deleteSchema),
  controllers.deleteSection,
);
export const safetyToolkitRoutes = router;
