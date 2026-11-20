// P2-SUP-12: /knowledge-base. Staff routes under /articles, customer and rider routes under /help.
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { KB_PERMISSION } from './knowledgeBase.constants';
import { knowledgeBaseServices as svc } from './knowledgeBase.service';
import { knowledgeBaseValidations as v } from './knowledgeBase.validation';

const router = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const idOf = (req: Request) => String(req.params.id);
const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
const paged = (res: Response, message: string, r: { data: unknown; meta: unknown }) =>
  res.status(httpStatus.OK).json({ success: true, message, data: r.data, meta: r.meta });
const pagingOf = (req: Request) => {
  const q = req.query as Record<string, string>;
  return { ...q, page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined };
};

const view = requirePermission(KB_PERMISSION.view);
const manage = requirePermission(KB_PERMISSION.manage);
const customerAuth = auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider);

// ---- customer / rider: published articles of their audience only ------------

router.get(
  '/help',
  customerAuth,
  validateRequest(v.customerListZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    paged(res, 'Articles retrieved successfully', await svc.helpList(pagingOf(req), req.user.role as string));
  }),
);

router.get(
  '/help/:id',
  customerAuth,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article retrieved successfully', await svc.helpGet(idOf(req), req.user.role as string));
  }),
);

// ---- staff -------------------------------------------------------------------

router.get(
  '/articles',
  view,
  validateRequest(v.staffListZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    paged(res, 'Articles retrieved successfully', await svc.staffList(pagingOf(req), getAccess(res)));
  }),
);

router.post(
  '/articles',
  manage,
  validateRequest(v.createZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article created', await svc.create(req.body, actorOf(req), getAccess(res)), httpStatus.CREATED);
  }),
);

router.get(
  '/articles/:id',
  view,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article retrieved successfully', await svc.staffGet(idOf(req), getAccess(res)));
  }),
);

router.patch(
  '/articles/:id',
  manage,
  validateRequest(v.updateZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article updated', await svc.update(idOf(req), req.body, actorOf(req), getAccess(res)));
  }),
);

router.post(
  '/articles/:id/publish',
  manage,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article published', await svc.publish(idOf(req), actorOf(req), getAccess(res)));
  }),
);

router.delete(
  '/articles/:id/draft',
  manage,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Draft discarded', await svc.discardDraft(idOf(req), actorOf(req), getAccess(res)));
  }),
);

router.post(
  '/articles/:id/archive',
  manage,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Article archived', await svc.archive(idOf(req), actorOf(req), getAccess(res)));
  }),
);

router.get(
  '/articles/:id/versions',
  view,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Versions retrieved successfully', await svc.versions(idOf(req), getAccess(res)));
  }),
);

router.get(
  '/articles/:id/versions/:version',
  view,
  validateRequest(v.versionZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Version retrieved successfully', await svc.versionOf(idOf(req), Number(req.params.version), getAccess(res)));
  }),
);

router.get(
  '/articles/:id/snippet',
  view,
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Snippet retrieved successfully', await svc.snippet(idOf(req), getAccess(res)));
  }),
);

router.get(
  '/cases/:caseId/related',
  view,
  validateRequest(v.relatedZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Related articles retrieved successfully', await svc.related(String(req.params.caseId), getAccess(res)));
  }),
);

export const knowledgeBaseRoutes = router;
