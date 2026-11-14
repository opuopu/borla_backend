import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { supportInboxServices } from './supportCase.inbox';
import { supportQualityServices } from './supportCase.quality';
import { supportCaseServices } from './supportCase.service';
import { supportTemplateServices } from './supportTemplate.service';
import { supportCaseValidations as v } from './supportCase.validation';

const router = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const idOf = (req: Request) => String(req.params.id);
const customerAuth = auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider);

const paged = (res: Response, message: string, r: { data: unknown; meta: never }) =>
  res.status(httpStatus.OK).json({ success: true, message, data: r.data, meta: r.meta });

// ---- customer / rider (declared before /:id so "mine" is not an id) --------

router.post(
  '/',
  customerAuth,
  validateRequest(v.openCaseZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const { supportCase, created } = await supportCaseServices.openCase(actorOf(req), req.body);
    sendResponse(res, {
      statusCode: created ? httpStatus.CREATED : httpStatus.OK,
      success: true,
      message: created ? 'Support case opened' : 'You already have an open case for this conversation',
      data: supportCase,
    });
  }),
);

router.get(
  '/mine',
  customerAuth,
  validateRequest(v.myCasesZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await supportCaseServices.myCases(
      actorOf(req).userId,
      q.page ? Number(q.page) : undefined,
      q.limit ? Number(q.limit) : undefined,
    );
    paged(res, 'Cases retrieved successfully', r as never);
  }),
);

router.get(
  '/mine/:id',
  customerAuth,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case retrieved successfully',
      data: await supportCaseServices.myCase(actorOf(req).userId, idOf(req)),
    });
  }),
);

router.post(
  '/mine/:id/csat',
  customerAuth,
  validateRequest(v.csatZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Thank you for your feedback',
      data: await supportQualityServices.submitCsat(actorOf(req).userId, idOf(req), req.body),
    });
  }),
);

// ---- staff -----------------------------------------------------------------

// Fixed paths first, so "templates" and "qa-sample" are not read as an id.
router.get(
  '/templates',
  requirePermission('support.cases:view'),
  validateRequest(v.templateListZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Templates retrieved successfully',
      data: await supportTemplateServices.list(
        { category: (req.query as Record<string, string>).category, includeInactive: (req.query as Record<string, string>).includeInactive === 'true' },
        getAccess(res),
      ),
    });
  }),
);

router.post(
  '/templates',
  requirePermission('support.escalations:do'),
  validateRequest(v.templateCreateZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Template created',
      data: await supportTemplateServices.create(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.patch(
  '/templates/:id',
  requirePermission('support.escalations:do'),
  validateRequest(v.templateUpdateZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Template updated',
      data: await supportTemplateServices.update(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.delete(
  '/templates/:id',
  requirePermission('support.escalations:do'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Template deactivated',
      data: await supportTemplateServices.remove(idOf(req), actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/templates/:id/render',
  requirePermission('support.cases:view'),
  validateRequest(v.templateRenderZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Template rendered',
      data: await supportTemplateServices.render(idOf(req), req.body.caseId, getAccess(res)),
    });
  }),
);

router.post(
  '/calls',
  requirePermission('support.cases:do'),
  validateRequest(v.callZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const r = await supportInboxServices.logCall(req.body, actorOf(req), getAccess(res));
    sendResponse(res, {
      statusCode: r.created ? httpStatus.CREATED : httpStatus.OK,
      success: true,
      message: r.created ? 'Phone case opened' : 'Call logged',
      data: r,
    });
  }),
);

router.get(
  '/qa-sample',
  requirePermission('support.escalations:do'),
  validateRequest(v.qaSampleZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'QA sample retrieved successfully',
      data: await supportQualityServices.qaSample(Number((req.query as Record<string, string>).count ?? 10), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/qa',
  requirePermission('support.escalations:do'),
  validateRequest(v.qaZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'QA review saved',
      data: await supportQualityServices.qaReview(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.get(
  '/',
  requirePermission('support.cases:view'),
  validateRequest(v.listCasesZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await supportCaseServices.listCases(
      { ...q, page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined },
      getAccess(res),
    );
    paged(res, 'Cases retrieved successfully', r as never);
  }),
);

router.get(
  '/:id',
  requirePermission('support.cases:view'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case retrieved successfully',
      data: await supportCaseServices.getCase(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/email',
  requirePermission('support.cases:do'),
  validateRequest(v.emailOutZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Email sent',
      data: await supportInboxServices.sendCaseEmail(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/assign',
  requirePermission('support.cases:do'),
  validateRequest(v.assignZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case assigned',
      data: await supportCaseServices.assignCase(idOf(req), req.body.assigneeId, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/status',
  requirePermission('support.cases:do'),
  validateRequest(v.statusZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case status updated',
      data: await supportCaseServices.changeStatus(
        idOf(req), req.body.status, req.body.note, actorOf(req), getAccess(res),
      ),
    });
  }),
);

router.post(
  '/:id/priority',
  requirePermission('support.cases:do'),
  validateRequest(v.priorityZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case priority updated',
      data: await supportCaseServices.changePriority(idOf(req), req.body.priority, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/notes',
  requirePermission('support.cases:do'),
  validateRequest(v.noteZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Note added',
      data: await supportCaseServices.addNote(idOf(req), req.body.text, actorOf(req), getAccess(res)),
    });
  }),
);

export const supportCaseRoutes = router;
