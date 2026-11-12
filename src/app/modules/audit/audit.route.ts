import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import { requirePermission } from '../access/access.middleware';
import catchAsync from '../../utils/catchAsync';
import { audit } from './audit.service';
import { auditValidations } from './audit.validation';

const router = Router();

// Read only. There is deliberately no create, update or delete endpoint.
router.get(
  '/',
  requirePermission('admin.audit:view'),
  validateRequest(auditValidations.listAuditZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const result = await audit.list({
      actorId: q.actorId,
      action: q.action,
      entityType: q.entityType,
      entityId: q.entityId,
      from: q.from,
      to: q.to,
      page: q.page ? Number(q.page) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    res.status(httpStatus.OK).json({
      success: true,
      message: 'Audit log retrieved successfully',
      data: result.data,
      meta: result.meta,
    });
  }),
);

export const auditRoutes = router;
