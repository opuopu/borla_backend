// BO-4 (BB-06, CD-134): institutional services phase 1a, staff only.
// Read = institutional:view (Account Manager, Operations, Finance, Founder,
// Auditor); set-up = institutional:do (Account Manager). Contract approval
// runs through /approvals (types institutional.contract_terms and
// institutional.contract). Zone scope is applied in the services.
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { AccountStatus, PERMS } from './institutional.constants';
import { institutionalContractServices as contracts } from './institutional.contract';
import { institutionalServices as services } from './institutional.service';
import { institutionalValidations as v } from './institutional.validation';

const router = Router();
const view = requirePermission(PERMS.view);
const manage = requirePermission(PERMS.manage);

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const q = (req: Request) => req.query as Record<string, string | undefined>;
const num = (s?: string) => (s ? Number(s) : undefined);
const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });
const paged = (res: Response, message: string, result: { data: unknown; meta: unknown }) =>
  res.status(httpStatus.OK).json({ success: true, message, data: result.data, meta: result.meta });

router.get(
  '/status',
  view,
  catchAsync(async (_req, res) => ok(res, 'Institutional status retrieved successfully', { enabled: await services.isEnabled() })),
);

router.get(
  '/overview',
  view,
  catchAsync(async (_req, res) => ok(res, 'Institutional overview retrieved successfully', await services.overview(getAccess(res)))),
);

// ---- accounts ----------------------------------------------------------------

router.get(
  '/accounts',
  view,
  catchAsync(async (req, res) => {
    const query = q(req);
    const result = await services.listAccounts(
      { sector: query.sector, status: query.status, zoneId: query.zoneId, search: query.search?.slice(0, 80), page: num(query.page), limit: num(query.limit) },
      getAccess(res),
    );
    paged(res, 'Institution accounts retrieved successfully', result);
  }),
);

router.post(
  '/accounts',
  manage,
  validateRequest(v.createAccount),
  catchAsync(async (req, res) =>
    ok(res, 'Institution account created successfully', await services.createAccount(req.body, actorOf(req), getAccess(res)), httpStatus.CREATED),
  ),
);

router.get(
  '/accounts/:id',
  view,
  validateRequest(v.idOnly),
  catchAsync(async (req, res) => ok(res, 'Institution account retrieved successfully', await services.getAccount(req.params.id as string, getAccess(res)))),
);

router.patch(
  '/accounts/:id',
  manage,
  validateRequest(v.updateAccount),
  catchAsync(async (req, res) =>
    ok(res, 'Institution account updated successfully', await services.updateAccount(req.params.id as string, req.body, actorOf(req), getAccess(res))),
  ),
);

router.post(
  '/accounts/:id/transition',
  manage,
  validateRequest(v.transition),
  catchAsync(async (req, res) =>
    ok(
      res,
      'Institution account status changed successfully',
      await services.transitionAccount(req.params.id as string, req.body.to as AccountStatus, req.body.reason, actorOf(req), getAccess(res)),
    ),
  ),
);

router.post(
  '/accounts/:id/documents',
  manage,
  validateRequest(v.addDocument),
  catchAsync(async (req, res) =>
    ok(res, 'Document added successfully', await services.addDocument(req.params.id as string, req.body, actorOf(req), getAccess(res)), httpStatus.CREATED),
  ),
);

router.delete(
  '/accounts/:id/documents/:documentId',
  manage,
  validateRequest(v.removeDocument),
  catchAsync(async (req, res) =>
    ok(res, 'Document removed successfully', await services.removeDocument(req.params.id as string, req.params.documentId as string, actorOf(req), getAccess(res))),
  ),
);

// The path ends in /reveal-phone, so the staff phone mask lets the number through.
router.post(
  '/accounts/:id/contacts/:contactId/reveal-phone',
  manage,
  validateRequest(v.revealPhone),
  catchAsync(async (req, res) =>
    ok(
      res,
      'Phone number revealed',
      await services.revealContactPhone(req.params.id as string, req.params.contactId as string, req.body.reason, actorOf(req), getAccess(res)),
    ),
  ),
);

// ---- sites -------------------------------------------------------------------

router.post(
  '/accounts/:id/sites',
  manage,
  validateRequest(v.createSite),
  catchAsync(async (req, res) =>
    ok(res, 'Site created successfully', await services.createSite(req.params.id as string, req.body, actorOf(req), getAccess(res)), httpStatus.CREATED),
  ),
);

router.patch(
  '/sites/:id',
  manage,
  validateRequest(v.updateSite),
  catchAsync(async (req, res) => ok(res, 'Site updated successfully', await services.updateSite(req.params.id as string, req.body, actorOf(req), getAccess(res)))),
);

// ---- contracts ---------------------------------------------------------------

router.get(
  '/contracts',
  view,
  catchAsync(async (req, res) => {
    const query = q(req);
    const result = await contracts.listContracts(
      { institutionId: query.institutionId, status: query.status, page: num(query.page), limit: num(query.limit) },
      getAccess(res),
    );
    paged(res, 'Contracts retrieved successfully', result);
  }),
);

router.post(
  '/accounts/:id/contracts',
  manage,
  validateRequest(v.createContract),
  catchAsync(async (req, res) =>
    ok(res, 'Contract drafted successfully', await contracts.createContract(req.params.id as string, req.body, actorOf(req), getAccess(res)), httpStatus.CREATED),
  ),
);

router.get(
  '/contracts/:id',
  view,
  validateRequest(v.idOnly),
  catchAsync(async (req, res) => ok(res, 'Contract retrieved successfully', await contracts.getContract(req.params.id as string, getAccess(res)))),
);

router.post(
  '/contracts/:id/versions',
  manage,
  validateRequest(v.newVersion),
  catchAsync(async (req, res) =>
    ok(
      res,
      'New contract version drafted successfully',
      await contracts.createNewVersion(req.params.id as string, req.body.changeNote, actorOf(req), getAccess(res)),
      httpStatus.CREATED,
    ),
  ),
);

router.patch(
  '/contracts/:id/versions/:versionId',
  manage,
  validateRequest(v.updateVersion),
  catchAsync(async (req, res) =>
    ok(
      res,
      'Contract version updated successfully',
      await contracts.updateDraftVersion(req.params.id as string, req.params.versionId as string, req.body, actorOf(req), getAccess(res)),
    ),
  ),
);

router.post(
  '/contracts/:id/versions/:versionId/submit',
  requirePermission('institutional.terms:prepare'),
  validateRequest(v.submitVersion),
  catchAsync(async (req, res) =>
    ok(
      res,
      'Contract version submitted for approval',
      await contracts.submitVersion(req.params.id as string, req.params.versionId as string, req.body.reason, actorOf(req), getAccess(res)),
    ),
  ),
);

// ---- schedules (templates and calendar preview only) -------------------------

router.get(
  '/schedules',
  view,
  catchAsync(async (req, res) => {
    const query = q(req);
    ok(
      res,
      'Schedules retrieved successfully',
      await services.listSchedules(
        { institutionId: query.institutionId, siteId: query.siteId, active: query.active === undefined ? undefined : query.active === 'true' },
        getAccess(res),
      ),
    );
  }),
);

router.post(
  '/accounts/:id/schedules',
  manage,
  validateRequest(v.createSchedule),
  catchAsync(async (req, res) =>
    ok(res, 'Schedule created successfully', await services.createSchedule(req.params.id as string, req.body, actorOf(req), getAccess(res)), httpStatus.CREATED),
  ),
);

router.patch(
  '/schedules/:id',
  manage,
  validateRequest(v.updateSchedule),
  catchAsync(async (req, res) =>
    ok(res, 'Schedule updated successfully', await services.updateSchedule(req.params.id as string, req.body, actorOf(req), getAccess(res))),
  ),
);

router.get(
  '/schedules/:id/occurrences',
  view,
  validateRequest(v.scheduleRange),
  catchAsync(async (req, res) => {
    const query = q(req);
    const access = getAccess(res);
    await services.loadSchedule(req.params.id as string, access); // 404 and zone scope
    ok(
      res,
      'Schedule occurrences previewed successfully',
      await services.previewOccurrences({ from: query.from as string, to: query.to as string, scheduleId: req.params.id as string }, access),
    );
  }),
);

router.get(
  '/occurrences',
  view,
  validateRequest(v.range),
  catchAsync(async (req, res) => {
    const query = q(req);
    ok(
      res,
      'Occurrences previewed successfully',
      await services.previewOccurrences(
        { from: query.from as string, to: query.to as string, institutionId: query.institutionId, zoneId: query.zoneId },
        getAccess(res),
      ),
    );
  }),
);

export const institutionalRoutes = router;
