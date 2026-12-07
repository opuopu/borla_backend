// BO-2 (CD-132/133): /growth/segments and /growth/campaigns. Zone scope and
// every rule are enforced in the services; phone-named fields are masked for
// staff by the global response masking and the services mask the rest.
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { CampaignAction } from './campaign.rules';
import { campaignServices as campaigns } from './campaign.service';
import { segmentServices as segments } from './segment.service';
import { growthValidations as v } from './segmentCampaign.validation';

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const ok = (res: Response, message: string, data: unknown, meta?: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data, meta: meta as never });
const sendCsv = (res: Response, file: { filename: string; csv: string }) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.status(httpStatus.OK).send(file.csv);
};
const pageOf = (req: Request) => {
  const q = req.query as Record<string, string>;
  return { page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined };
};
const id = (req: Request) => String(req.params.id);

// ---- segments ----------------------------------------------------------------
const segmentRouter = Router();
const viewSegments = requirePermission('growth.segments:view');
const manageSegments = requirePermission('growth.segments:do');

segmentRouter.get(
  '/catalogue',
  viewSegments,
  catchAsync(async (_req, res) => ok(res, 'Segment fields and templates', segments.catalogue())),
);
segmentRouter.get(
  '/overview',
  viewSegments,
  validateRequest(v.segmentOverview),
  catchAsync(async (req, res) =>
    ok(res, 'Segment overview', await segments.overview(getAccess(res), req.query.zoneId as string | undefined)),
  ),
);
segmentRouter.post(
  '/preview',
  viewSegments,
  validateRequest(v.segmentPreview),
  catchAsync(async (req, res) => ok(res, 'Audience preview', await segments.preview(req.body, getAccess(res)))),
);
segmentRouter.get(
  '/',
  viewSegments,
  validateRequest(v.segmentList),
  catchAsync(async (req, res) => ok(res, 'Segments retrieved', await segments.list(getAccess(res), req.query as never))),
);
segmentRouter.post(
  '/',
  manageSegments,
  validateRequest(v.segmentCreate),
  catchAsync(async (req, res) => ok(res, 'Segment created', await segments.create(req.body, actorOf(req), getAccess(res)))),
);
segmentRouter.get(
  '/:id',
  viewSegments,
  validateRequest(v.byId),
  catchAsync(async (req, res) => ok(res, 'Segment retrieved', await segments.get(id(req), getAccess(res)))),
);
segmentRouter.patch(
  '/:id',
  manageSegments,
  validateRequest(v.segmentUpdate),
  catchAsync(async (req, res) =>
    ok(res, 'Segment updated', await segments.update(id(req), req.body, actorOf(req), getAccess(res))),
  ),
);
segmentRouter.post(
  '/:id/refresh',
  manageSegments,
  validateRequest(v.byId),
  catchAsync(async (req, res) => ok(res, 'Segment refreshed', await segments.refresh(id(req), actorOf(req), getAccess(res)))),
);
segmentRouter.post(
  '/:id/archive',
  manageSegments,
  validateRequest(v.byId),
  catchAsync(async (req, res) => ok(res, 'Segment archived', await segments.archive(id(req), actorOf(req), getAccess(res)))),
);
segmentRouter.get(
  '/:id/members',
  viewSegments,
  validateRequest(v.paged),
  catchAsync(async (req, res) => {
    const r = await segments.members(id(req), getAccess(res), pageOf(req));
    ok(res, 'Segment members retrieved', r.data, r.meta);
  }),
);
// Export: Growth only, masked contact details, audited.
segmentRouter.get(
  '/:id/export',
  manageSegments,
  validateRequest(v.byId),
  catchAsync(async (req, res) => sendCsv(res, await segments.exportMembers(id(req), actorOf(req), getAccess(res)))),
);

// ---- campaigns ---------------------------------------------------------------
const campaignRouter = Router();
const viewCampaigns = requirePermission('growth.campaigns:view');
const prepareCampaigns = requirePermission('growth.campaigns:prepare');
const reviewCampaigns = requirePermission(
  'growth.campaignCapacity:do',
  'growth.campaignWording:do',
  'growth.campaignFinance:prepare',
  'growth.campaignFinance:approve',
);
// Pausing or stopping is open to Growth and to the Founder.
const controlCampaigns = requirePermission('growth.campaigns:prepare', 'growth.campaigns:approve');

campaignRouter.get(
  '/',
  viewCampaigns,
  validateRequest(v.campaignList),
  catchAsync(async (req, res) => {
    const r = await campaigns.list(getAccess(res), { status: req.query.status as string | undefined, ...pageOf(req) });
    ok(res, 'Campaigns retrieved', r.data, r.meta);
  }),
);
campaignRouter.post(
  '/',
  prepareCampaigns,
  validateRequest(v.campaignCreate),
  catchAsync(async (req, res) => ok(res, 'Campaign created', await campaigns.create(req.body, actorOf(req), getAccess(res)))),
);
campaignRouter.get(
  '/:id',
  viewCampaigns,
  validateRequest(v.byId),
  catchAsync(async (req, res) => ok(res, 'Campaign retrieved', await campaigns.get(id(req), actorOf(req), getAccess(res)))),
);
campaignRouter.patch(
  '/:id',
  prepareCampaigns,
  validateRequest(v.campaignUpdate),
  catchAsync(async (req, res) =>
    ok(res, 'Campaign updated', await campaigns.update(id(req), req.body, actorOf(req), getAccess(res))),
  ),
);
campaignRouter.post(
  '/:id/submit',
  prepareCampaigns,
  validateRequest(v.byId),
  catchAsync(async (req, res) =>
    ok(res, 'Campaign submitted for review', await campaigns.submit(id(req), actorOf(req), getAccess(res))),
  ),
);
campaignRouter.post(
  '/:id/review',
  reviewCampaigns,
  validateRequest(v.campaignReview),
  catchAsync(async (req, res) =>
    ok(res, 'Review recorded', await campaigns.review(id(req), req.body, actorOf(req), getAccess(res))),
  ),
);
campaignRouter.post(
  '/:id/request-activation',
  prepareCampaigns,
  validateRequest(v.campaignRequestActivation),
  catchAsync(async (req, res) =>
    ok(res, 'Activation requested', await campaigns.requestActivation(id(req), req.body.reason, actorOf(req), getAccess(res))),
  ),
);
campaignRouter.post(
  '/:id/withdraw',
  prepareCampaigns,
  validateRequest(v.byId),
  catchAsync(async (req, res) =>
    ok(res, 'Campaign returned to draft', await campaigns.withdraw(id(req), actorOf(req), getAccess(res))),
  ),
);
(['pause', 'resume', 'end', 'cancel'] as CampaignAction[]).forEach(action => {
  campaignRouter.post(
    `/:id/${action}`,
    controlCampaigns,
    validateRequest(v.campaignAction),
    catchAsync(async (req, res) =>
      ok(res, `Campaign ${action} recorded`, await campaigns.act(id(req), action, req.body?.reason ?? null, actorOf(req), getAccess(res))),
    ),
  );
});
campaignRouter.get(
  '/:id/audience',
  viewCampaigns,
  validateRequest(v.paged),
  catchAsync(async (req, res) => {
    const r = await campaigns.audience(id(req), getAccess(res), pageOf(req));
    ok(res, 'Campaign audience retrieved', r.data, r.meta);
  }),
);
campaignRouter.get(
  '/:id/audience/export',
  prepareCampaigns,
  validateRequest(v.byId),
  catchAsync(async (req, res) => sendCsv(res, await campaigns.exportAudience(id(req), actorOf(req), getAccess(res)))),
);

export const growthSegmentRoutes = segmentRouter;
export const growthCampaignRoutes = campaignRouter;
