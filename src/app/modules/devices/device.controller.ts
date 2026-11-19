import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { deviceService } from './device.service';

const registerDevice = catchAsync(async (req: Request, res: Response) => {
  const result = await deviceService.registerDevice(
    req.user?.userId as string,
    req.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Device registered',
    data: result,
  });
});

const unregisterDevice = catchAsync(async (req: Request, res: Response) => {
  const result = await deviceService.unregisterDevice(
    req.user?.userId as string,
    req.body.token,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Device unregistered',
    data: result,
  });
});

export const deviceController = { registerDevice, unregisterDevice };
