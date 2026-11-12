import { Router } from 'express';
import { healthController } from './health.controller';

const router = Router();

// Public liveness/readiness probe for load balancers, k8s and CI.
router.get('/', healthController.getHealth);

export const healthRoutes = router;
