import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { runSimulation } from './pricing.simulation';
import { getWorkbench } from './pricing.workbench';

const workbench = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Pricing workbench retrieved successfully',
    data: await getWorkbench(),
  });
});

const simulate = catchAsync(async (req: Request, res: Response) => {
  const { days, ...proposal } = req.body;
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Simulation computed (nothing was changed)',
    data: await runSimulation(proposal, days),
  });
});

export const pricingControllers = { workbench, simulate };
