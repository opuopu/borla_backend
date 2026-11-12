import { Router } from 'express';
import auth from '../../middleware/auth';
import { ADMIN_ROLES } from '../users/user.constants';
import { jobEventControllers } from './jobEvent.controller';

const router = Router();

// Staff only until permissions exist (P1-FND-3); customer/rider timelines
// come with the resync endpoint (realtime R1).
router.get('/:ref', auth(...ADMIN_ROLES), jobEventControllers.getJobEvents);

export const jobEventRoutes = router;
