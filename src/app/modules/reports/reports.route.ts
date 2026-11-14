import { Router } from 'express';
import validateRequest from '../../middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import { reportControllers } from './reports.controller';
import { reportValidations } from './reports.validation';

const router = Router();
const perm = requirePermission('reports.kpi:view');

// P2-RPT-1: staff-only. Static paths are declared before /:key.
router.get('/', perm, reportControllers.catalogue);
router.get('/snapshots', perm, validateRequest(reportValidations.snapshotsZodSchema), reportControllers.listSnapshots);
router.get(
  '/snapshots/:id/download',
  perm,
  validateRequest(reportValidations.downloadZodSchema),
  reportControllers.downloadSnapshot,
);
router.get('/:key', perm, validateRequest(reportValidations.readZodSchema), reportControllers.read);
router.get('/:key/export', perm, validateRequest(reportValidations.readZodSchema), reportControllers.exportCsv);

export const reportRoutes = router;
