import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess } from '../access/access.middleware';
import { kpiServices } from './kpi.service';

const overview = catchAsync(async (req: Request, res: Response) => {
  const data = await kpiServices.overview(getAccess(res), req.query as never);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'KPI overview retrieved successfully',
    data,
  });
});

const actions = catchAsync(async (req: Request, res: Response) => {
  const data = await kpiServices.actions(getAccess(res), req.query as never);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Action list retrieved successfully',
    data,
  });
});

export const kpiControllers = { overview, actions };
