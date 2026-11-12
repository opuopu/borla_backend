import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { jobEventServices } from './jobEvent.service';

const getJobEvents = catchAsync(async (req: Request, res: Response) => {
  const result = await jobEventServices.getJobEvents(String(req.params.ref));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Job events retrieved successfully',
    data: result,
  });
});

export const jobEventControllers = { getJobEvents };
