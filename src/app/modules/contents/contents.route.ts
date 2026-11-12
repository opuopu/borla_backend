import { Router } from 'express';
import auth from '../../middleware/auth';
import { ADMIN_ROLES, ALL_ROLES } from '../users/user.constants';
import { contentController } from './content.controller';

const router = Router();

// K10: contact messages need a signed-in account; content edits are staff-only.
router.post('/contact-message', auth(...ALL_ROLES), contentController.contactUs);
router.patch('/', auth(...ADMIN_ROLES), contentController.updateContents);
// Public: app and dashboard read terms, privacy and about text.
router.get('/', contentController.getContents);

export const contentsRoutes = router;
