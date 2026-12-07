import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from 'app/utils/catchAsync';
import sendResponse from 'app/utils/sendResponse';
import type { Access } from '../access/access.service';
import { bdServices } from './bd.service';
import { retentionServices } from './retention.service';

const accessOf = (res: Response) => res.locals.access as Access;
const actorOf = (req: Request, res: Response) => ({ access: accessOf(res), ip: req.ip ?? null });

const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

const retentionSummary = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Retention summary retrieved successfully', await retentionServices.summary(req.query as never, accessOf(res)));
});

const retentionCohorts = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Retention cohorts retrieved successfully', await retentionServices.cohorts(req.query as never, accessOf(res)));
});

const retentionRecovery = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Recovery lists retrieved successfully', await retentionServices.recovery(req.query as never, accessOf(res)));
});

const listOpportunities = catchAsync(async (req: Request, res: Response) => {
  const result = await bdServices.list(req.query as never, accessOf(res));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Opportunities retrieved successfully',
    data: result.data,
    meta: result.meta,
  });
});

const opportunitySummary = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Pipeline summary retrieved successfully', await bdServices.summary(req.query as never, accessOf(res)));
});

const getOpportunity = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Opportunity retrieved successfully', await bdServices.getOne(req.params.id as string, accessOf(res)));
});

const createOpportunity = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Opportunity created successfully', await bdServices.create(req.body, actorOf(req, res)), httpStatus.CREATED);
});

const updateOpportunity = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Opportunity updated successfully', await bdServices.update(req.params.id as string, req.body, actorOf(req, res)));
});

const changeOpportunityStage = catchAsync(async (req: Request, res: Response) => {
  ok(res, 'Stage changed successfully', await bdServices.changeStage(req.params.id as string, req.body, actorOf(req, res)));
});

const revealOpportunityContact = catchAsync(async (req: Request, res: Response) => {
  ok(
    res,
    'Contact details revealed',
    await bdServices.revealContact(req.params.id as string, req.body.reason, actorOf(req, res)),
  );
});

export const growthControllers = {
  retentionSummary,
  retentionCohorts,
  retentionRecovery,
  listOpportunities,
  opportunitySummary,
  getOpportunity,
  createOpportunity,
  updateOpportunity,
  changeOpportunityStage,
  revealOpportunityContact,
};
