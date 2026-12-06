import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import auth from '../../middleware/auth';
import { USER_ROLE } from '../users/user.constants';
import { riskMeasureServices as m } from './risk.measures.service';
import { riskServices } from './risk.service';
import { riskValidations as v } from './risk.validation';

const router = Router();

const personAuth = auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider);
// Reading measures and appeals: any of the cells of the three resources.
const READ_KEYS = [
  'risk.restriction:view',
  'risk.restriction:do',
  'risk.restriction:approve',
  'risk.freeze:view',
  'risk.freeze:prepare',
  'risk.freeze:approve',
  'risk.appeal:view',
  'risk.appeal:prepare',
  'risk.appeal:approve',
];
const paged = (res: Response, message: string, r: { data: unknown; meta: unknown }) =>
  res.status(httpStatus.OK).json({ success: true, message, data: r.data, meta: r.meta });

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const idOf = (req: Request) => String(req.params.id);

router.get(
  '/alerts',
  requirePermission('risk.alerts:view'),
  validateRequest(v.listZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await riskServices.listAlerts(
      {
        ...q,
        page: q.page ? Number(q.page) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      },
      getAccess(res),
    );
    res.status(httpStatus.OK).json({
      success: true,
      message: 'Alerts retrieved successfully',
      data: r.data,
      meta: r.meta,
    });
  }),
);

router.get(
  '/alerts/:id',
  requirePermission('risk.alerts:view'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Alert retrieved successfully',
      data: await riskServices.getAlert(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/alerts/:id/assign',
  requirePermission('risk.alerts:do'),
  validateRequest(v.assignZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Alert assigned',
      data: await riskServices.assignAlert(
        idOf(req),
        req.body.assigneeId,
        actorOf(req),
        getAccess(res),
      ),
    });
  }),
);

router.post(
  '/alerts/:id/status',
  requirePermission('risk.alerts:do'),
  validateRequest(v.statusZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Alert status updated',
      data: await riskServices.changeStatus(
        idOf(req),
        req.body.status,
        req.body.note,
        actorOf(req),
        getAccess(res),
      ),
    });
  }),
);

router.post(
  '/alerts/:id/notes',
  requirePermission('risk.alerts:do'),
  validateRequest(v.noteZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Note added',
      data: await riskServices.addNote(idOf(req), req.body.text, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/alerts/:id/evidence',
  requirePermission('risk.alerts:do'),
  validateRequest(v.evidenceZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Evidence added',
      data: await riskServices.addEvidence(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/alerts/:id/decision',
  requirePermission('risk.alerts:do'),
  validateRequest(v.decisionZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Decision recorded',
      data: await riskServices.decide(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

// ---- P2-RSK-2: restrictions, freezes and appeals ---------------------------
// The /me and /appeals/mine routes come before the /:id ones.

router.get(
  '/me',
  personAuth,
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Account status retrieved successfully',
      data: await m.myStatus(actorOf(req).userId),
    });
  }),
);

router.post(
  '/appeals/mine',
  personAuth,
  validateRequest(v.myAppealZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Appeal submitted',
      data: await m.submitAppeal(actorOf(req).userId, req.body),
    });
  }),
);

router.get(
  '/appeals',
  requirePermission(...READ_KEYS),
  validateRequest(v.appealListZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    paged(
      res,
      'Appeals retrieved successfully',
      await m.listAppeals(
        {
          ...q,
          overdue: q.overdue === 'true' ? true : undefined,
          page: q.page ? Number(q.page) : undefined,
          limit: q.limit ? Number(q.limit) : undefined,
        },
        getAccess(res),
      ),
    );
  }),
);

router.post(
  '/appeals/:id/decision-request',
  requirePermission('risk.appeal:prepare'),
  validateRequest(v.appealDecisionZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Appeal decision sent for approval',
      data: await m.requestAppealDecision(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/restrictions',
  requirePermission('risk.restriction:do'),
  validateRequest(v.restrictionZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Restriction placed',
      data: await m.placeRestriction(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/freezes',
  requirePermission('risk.freeze:prepare'),
  validateRequest(v.freezeZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Freeze sent for approval',
      data: await m.requestFreeze(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.get(
  '/measures',
  requirePermission(...READ_KEYS),
  validateRequest(v.measureListZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    paged(
      res,
      'Measures retrieved successfully',
      await m.listMeasures(
        {
          ...q,
          page: q.page ? Number(q.page) : undefined,
          limit: q.limit ? Number(q.limit) : undefined,
        },
        getAccess(res),
      ),
    );
  }),
);

router.get(
  '/measures/:id',
  requirePermission(...READ_KEYS),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Measure retrieved successfully',
      data: await m.getMeasure(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/measures/:id/confirm',
  requirePermission('risk.restriction:do'),
  validateRequest(v.noteBodyZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Confirmation sent to a manager',
      data: await m.requestConfirmation(idOf(req), req.body.note, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/measures/:id/lift',
  requirePermission('risk.restriction:do', 'risk.freeze:prepare'),
  validateRequest(v.noteBodyZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await m.liftMeasure(idOf(req), req.body.note, actorOf(req), getAccess(res));
    // E2E-45: lifting a freeze only asks for approval (the account stays
    // frozen until a Founder decides); a restriction is lifted at once.
    sendResponse(res, {
      statusCode: data.pendingApproval ? httpStatus.ACCEPTED : httpStatus.OK,
      success: true,
      message: data.pendingApproval ? 'Lift requested, awaiting approval' : 'Restriction lifted',
      data,
    });
  }),
);

export const riskRoutes = router;
