import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { supportAssignServices } from './supportCase.assign';
import { supportFollowUpServices } from './supportCase.followUp.service';
import { supportInboxServices } from './supportCase.inbox';
import { supportMergeServices } from './supportCase.merge';
import { supportPickupServices } from './supportCase.pickup';
import { REVEAL_KEYS } from '../person360/person360.masking';
import { supportSafetyServices } from './supportCase.safety';
import { supportQualityServices } from './supportCase.quality';
import { supportCaseServices } from './supportCase.service';
import { supportTaskServices } from './supportCase.tasks.service';
import { supportDepartmentServices } from './supportCase.department.service';
import { TEAM_PERMISSION } from './supportCase.tasks';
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

// P2-SUP-7 (CD-81): wording for the app's emergency screen; no 24/7 promise unless the on-call rota is on.
router.get(
  '/emergency-notice',
  customerAuth,
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Emergency notice retrieved successfully',
      data: await supportSafetyServices.notice(),
    });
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

// P2-SUP-7 (CD-87): Emergency & Safety queue. Fixed path first so "safety" is not read as a case id.
router.get(
  '/safety',
  requirePermission('support.cases:view', 'support.safety:view'),
  validateRequest(v.safetyQueueZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;
    const r = await supportSafetyServices.queue(
      {
        state: q.state as never,
        serious: q.serious as boolean | undefined,
        awaitingReview: q.awaitingReview as boolean | undefined,
        page: q.page ? Number(q.page) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      },
      getAccess(res),
    );
    res.status(httpStatus.OK).json({
      success: true,
      message: 'Safety queue retrieved successfully',
      data: r.data,
      meta: r.meta,
      summary: r.summary,
      guide: r.guide,
    });
  }),
);

// P2-SUP-5: team tasks. Fixed paths first so "tasks" is not read as a case id.
// Team members (not only support staff) reach the queue, acknowledge and complete;
// the service checks the task's own team permission.
const teamPermissions = Object.values(TEAM_PERMISSION);

router.get(
  '/tasks',
  requirePermission('support.cases:view', ...teamPermissions),
  validateRequest(v.taskQueueZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await supportTaskServices.queue(
      {
        team: q.team as never,
        status: q.status,
        page: q.page ? Number(q.page) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      },
      getAccess(res),
    );
    paged(res, 'Tasks retrieved successfully', r as never);
  }),
);

router.post(
  '/tasks/:taskId/acknowledge',
  requirePermission(...teamPermissions),
  validateRequest(v.taskIdZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Task acknowledged',
      data: await supportTaskServices.acknowledgeTask(String(req.params.taskId), actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/tasks/:taskId/complete',
  requirePermission(...teamPermissions),
  validateRequest(v.taskCompleteZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Task completed',
      data: await supportTaskServices.completeTask(
        String(req.params.taskId), req.body.resultNote, actorOf(req), getAccess(res), req.body.outcome,
      ),
    });
  }),
);

router.post(
  '/tasks/:taskId/cancel',
  requirePermission('support.cases:do'),
  validateRequest(v.taskCancelZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Task cancelled',
      data: await supportTaskServices.cancelTask(
        String(req.params.taskId), req.body.reason, actorOf(req), getAccess(res),
      ),
    });
  }),
);

// AP-15f (CD-124): department SLA. Fixed paths first so they are not read as a case id.
router.get(
  '/department-sla/report',
  // Report readers (the support report screen) see it too.
  requirePermission('support.cases:view', 'reports.kpi:view'),
  validateRequest(v.departmentReportZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Department SLA report retrieved successfully',
      data: await supportDepartmentServices.report(
        { from: q.from, to: q.to, department: q.department },
        getAccess(res),
      ),
    });
  }),
);

router.get(
  '/handoffs',
  requirePermission('support.cases:view'),
  validateRequest(v.handoffQueueZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await supportDepartmentServices.queue(
      {
        department: q.department,
        departmentSla: q.departmentSla,
        page: q.page ? Number(q.page) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      },
      getAccess(res),
    );
    paged(res, 'Handoffs retrieved successfully', r as never);
  }),
);

// BO-1 (CD-129, CD-130): the target table (matrix + task categories). Reading is for
// support and settings readers; a change needs the technical-settings permission and is audited.
router.get(
  '/department-sla/config',
  requirePermission('support.cases:view', 'settings.technical:view', 'reports.kpi:view', ...teamPermissions),
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Department SLA targets retrieved successfully',
      data: await supportDepartmentServices.getConfig(),
    });
  }),
);

router.put(
  '/department-sla/config/targets',
  requirePermission('settings.technical:do'),
  validateRequest(v.olaTargetZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: req.body.reset ? 'Target reset to the default' : 'Target saved',
      data: await supportDepartmentServices.setTarget(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

// The department (its team permission) works a handoff; the service checks membership.
const handoffWorkers = ['support.cases:do', ...teamPermissions];

(['accept', 'cancel'] as const).forEach(action => {
  router.post(
    `/handoffs/:handoffId/${action}`,
    requirePermission(...handoffWorkers),
    validateRequest(v.handoffIdZodSchema),
    catchAsync(async (req: Request, res: Response) => {
      sendResponse(res, {
        statusCode: httpStatus.OK,
        success: true,
        message: `Handoff ${action === 'accept' ? 'accepted' : 'cancelled'}`,
        data: await supportDepartmentServices[action](String(req.params.handoffId), actorOf(req), getAccess(res)),
      });
    }),
  );
});

router.post(
  '/handoffs/:handoffId/resolve',
  requirePermission(...handoffWorkers),
  validateRequest(v.handoffResolveZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Handoff resolved',
      data: await supportDepartmentServices.resolve(
        String(req.params.handoffId), req.body, actorOf(req), getAccess(res),
      ),
    });
  }),
);

router.post(
  '/handoffs/:handoffId/wait',
  requirePermission(...handoffWorkers),
  validateRequest(v.handoffWaitZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Wait recorded',
      data: await supportDepartmentServices.wait(String(req.params.handoffId), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/handoffs/:handoffId/resume',
  requirePermission(...handoffWorkers),
  validateRequest(v.handoffIdZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Task resumed',
      data: await supportDepartmentServices.resume(String(req.params.handoffId), actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/handoffs/:handoffId/reassign',
  requirePermission(...handoffWorkers),
  validateRequest(v.handoffReassignZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Task reassigned',
      data: await supportDepartmentServices.reassign(
        String(req.params.handoffId), req.body, actorOf(req), getAccess(res),
      ),
    });
  }),
);

router.post(
  '/:id/handoffs',
  requirePermission('support.cases:do', ...teamPermissions),
  validateRequest(v.handoffCreateZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Case handed to the department',
      data: await supportDepartmentServices.handOff(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.get(
  '/:id/tasks',
  requirePermission('support.cases:view'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Tasks retrieved successfully',
      data: await supportTaskServices.listForCase(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/tasks',
  requirePermission('support.cases:do'),
  validateRequest(v.taskCreateZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Task handed to the team',
      data: await supportTaskServices.createTask(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.get(
  '/assignment',
  requirePermission('support.cases:view'),
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Assignment queue and agents',
      data: await supportAssignServices.overview(getAccess(res)),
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

// P2-SUP-11 (CD-90): duplicate cases and controlled merge. Fixed paths first.
// An agent proposes; only the CX Supervisor or an Operations Manager merges (checked in the service).
router.post(
  '/merge-proposals',
  requirePermission('support.cases:do'),
  validateRequest(v.mergeZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Merge proposed',
      data: await supportMergeServices.proposeMerge(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/merge',
  requirePermission('support.cases:view'),
  validateRequest(v.mergeZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Cases merged',
      data: await supportMergeServices.mergeCases(req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.get(
  '/resolve/:caseNumber',
  requirePermission('support.cases:view'),
  validateRequest(v.caseNumberZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case resolved',
      data: await supportMergeServices.resolveCaseNumber(String(req.params.caseNumber), getAccess(res)),
    });
  }),
);

router.get(
  '/:id/duplicates',
  requirePermission('support.cases:view'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Duplicate suggestions retrieved successfully',
      data: await supportMergeServices.listDuplicates(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/duplicates/detect',
  requirePermission('support.cases:do'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Duplicate detection run',
      data: await supportMergeServices.detectOnDemand(idOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/duplicates/:dupId/dismiss',
  requirePermission('support.cases:do'),
  validateRequest(v.duplicateDismissZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Suggestion dismissed',
      data: await supportMergeServices.dismiss(idOf(req), String(req.params.dupId), actorOf(req), getAccess(res)),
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
  requirePermission('support.cases:view', 'support.safety:view'),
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

// P2-SUP-6 (CD-83): assignment. Fixed paths first so "assignment" and "agents" are not read as ids.
router.patch(
  '/agents/:userId',
  requirePermission('support.cases:view'),
  validateRequest(v.agentZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Agent updated',
      data: await supportAssignServices.updateAgent(
        String(req.params.userId), req.body, actorOf(req), getAccess(res),
      ),
    });
  }),
);

router.post(
  '/:id/accept',
  requirePermission('support.cases:do'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case accepted',
      data: await supportAssignServices.accept(idOf(req), actorOf(req), getAccess(res)),
    });
  }),
);

// Pick (an agent takes an unassigned case) needs support.cases:do; reassignment is
// for the CX Supervisor and Operations Managers, who may hold the view right only.
router.post(
  '/:id/assign',
  requirePermission('support.cases:view'),
  validateRequest(v.assignZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Case assigned',
      data: await supportAssignServices.manualAssign(
        idOf(req), req.body.assigneeId, req.body.reason, actorOf(req), getAccess(res),
      ),
    });
  }),
);

// CD-93: acknowledge the reopen review. Same people as reassignment (CX Supervisor,
// Operations Manager); the service checks the profile (403 otherwise).
router.post(
  '/:id/reopen-review/ack',
  requirePermission('support.cases:view'),
  validateRequest(v.reopenReviewAckZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Reopen review acknowledged',
      data: await supportCaseServices.acknowledgeReopenReview(idOf(req), req.body?.note, actorOf(req), getAccess(res)),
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
        idOf(req), req.body.status, req.body.note, actorOf(req), getAccess(res), req.body.waitingOn,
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

// P2-SUP-14 (CD-90): follow-up deadline. Set = target by priority, or an earlier custom time.
router.post(
  '/:id/follow-up',
  requirePermission('support.cases:do'),
  validateRequest(v.followUpZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Follow-up set',
      data: await supportFollowUpServices.setFollowUp(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

router.delete(
  '/:id/follow-up',
  requirePermission('support.cases:do'),
  validateRequest(v.followUpCancelZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Follow-up cleared',
      data: await supportFollowUpServices.cancelFollowUp(idOf(req), req.body?.note, actorOf(req), getAccess(res)),
    });
  }),
);

// Review and severity of a safety case. The service checks the CXS / OPM profile (403 otherwise).
router.post(
  '/:id/safety/review',
  requirePermission('support.cases:view'),
  validateRequest(v.safetyReviewZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Safety case reviewed',
      data: await supportSafetyServices.review(idOf(req), req.body.note, actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/safety/serious',
  requirePermission('support.cases:view'),
  validateRequest(v.safetySeriousZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Safety severity updated',
      data: await supportSafetyServices.setSerious(
        idOf(req), req.body.serious, req.body.note, actorOf(req), getAccess(res),
      ),
    });
  }),
);

// P2-SUP-8 (CD-84): pickup panel, multi-job links and cross-linked cases.
router.get(
  '/:id/pickups',
  requirePermission('support.cases:view'),
  validateRequest(v.idZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Pickup panel retrieved successfully',
      data: await supportPickupServices.pickupPanel(idOf(req), actorOf(req), getAccess(res)),
    });
  }),
);

router.post(
  '/:id/jobs',
  requirePermission('support.cases:do'),
  validateRequest(v.linkJobZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const r = await supportPickupServices.linkJob(idOf(req), req.body, actorOf(req), getAccess(res));
    sendResponse(res, {
      statusCode: r.created ? httpStatus.CREATED : httpStatus.OK,
      success: true,
      message: r.created ? 'Job linked' : 'Job already linked',
      data: r,
    });
  }),
);

router.delete(
  '/:id/jobs/:bookingId',
  requirePermission('support.cases:do'),
  validateRequest(v.unlinkJobZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Job unlinked',
      data: await supportPickupServices.unlinkJob(
        idOf(req), String(req.params.bookingId), req.body?.note, actorOf(req), getAccess(res),
      ),
    });
  }),
);

router.post(
  '/:id/links',
  requirePermission('support.cases:do'),
  validateRequest(v.linkCaseZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const r = await supportPickupServices.linkCase(idOf(req), req.body.caseId, req.body.note, actorOf(req), getAccess(res));
    sendResponse(res, {
      statusCode: r.created ? httpStatus.CREATED : httpStatus.OK,
      success: true,
      message: r.created ? 'Cases linked' : 'Cases already linked',
      data: r,
    });
  }),
);

router.delete(
  '/:id/links/:otherId',
  requirePermission('support.cases:do'),
  validateRequest(v.unlinkCaseZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Cases unlinked',
      data: await supportPickupServices.unlinkCase(
        idOf(req), String(req.params.otherId), req.body?.note, actorOf(req), getAccess(res),
      ),
    });
  }),
);

// CD-85: phones are masked for all staff; one number per reveal, with a reason, audit-logged, rate limited.
router.post(
  '/:id/reveal-phone',
  requirePermission(...REVEAL_KEYS),
  validateRequest(v.revealPhoneZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Phone number revealed',
      data: await supportPickupServices.revealCasePhone(idOf(req), req.body, actorOf(req), getAccess(res)),
    });
  }),
);

export const supportCaseRoutes = router;
