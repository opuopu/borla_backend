import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { disposalServices } from './disposal.service';
import { esgSummary } from './disposal.esg';
import type { Access } from '../access/access.service';
import { addExtraEvidence, submitAppeal } from './disposal.appeal';

const startTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.startTrip(req.user.userId, req.body);
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Disposal trip started. New offers are paused until you resume pickup.',
    data: result,
  });
});

const getMyActiveTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.getMyActiveTrip(req.user.userId);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: result ? 'Active trip retrieved successfully' : 'No active trip',
    data: result,
    nullable: true,
  });
});

const getMyTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.getMyTrip(
    String(req.params.id),
    req.user.userId,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Trip retrieved successfully',
    data: result,
  });
});

const arrive = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.arriveAtSite(
    String(req.params.id),
    req.user.userId,
    req.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Arrival recorded',
    data: result,
  });
});

const submitEvidence = catchAsync(async (req: Request, res: Response) => {
  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  const result = await disposalServices.submitEvidence(
    String(req.params.id),
    req.user.userId,
    { photo: files.photo?.[0], receipt: files.receipt?.[0] },
    req.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message:
      result.status === 'verified'
        ? 'Disposal verified'
        : 'Disposal evidence received and sent for review',
    data: result,
  });
});

// MA-6d0: "Add a new photo" while the disposal is flagged.
const addEvidence = catchAsync(async (req: Request, res: Response) => {
  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  const result = await addExtraEvidence(
    String(req.params.id),
    req.user.userId,
    files.photo?.[0],
    req.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Photo added for Compliance review',
    data: result,
  });
});

// MA-6d0: the rider appeals a flag (support case plus Compliance task).
const appeal = catchAsync(async (req: Request, res: Response) => {
  const files = (req.files ?? []) as Express.Multer.File[];
  const result = await submitAppeal(
    String(req.params.id),
    req.user.userId,
    req.body,
    files,
  );
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Appeal received',
    data: result,
  });
});

const resumePickup = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.resumePickup(
    String(req.params.id),
    req.user.userId,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Pickup resumed; the trip jobs are completed',
    data: result,
  });
});

const listTrips = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.listTrips(req.query as never);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Disposal trips retrieved successfully',
    meta: result.meta,
    data: result.data,
  });
});

const getEsgSummary = catchAsync(async (req: Request, res: Response) => {
  const result = await esgSummary(req.query as never, res.locals.access as Access);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'ESG summary retrieved successfully',
    data: result,
  });
});

const getTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.getTrip(String(req.params.id));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Disposal trip retrieved successfully',
    data: result,
  });
});

const verifyTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.verifyTrip(
    String(req.params.id),
    req.user.userId,
    req.body.note,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Disposal verified',
    data: result,
  });
});

const flagTrip = catchAsync(async (req: Request, res: Response) => {
  const result = await disposalServices.flagTrip(
    String(req.params.id),
    req.user.userId,
    req.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Disposal flagged',
    data: result,
  });
});

export const disposalControllers = {
  startTrip,
  getMyActiveTrip,
  getMyTrip,
  arrive,
  submitEvidence,
  addEvidence,
  appeal,
  resumePickup,
  listTrips,
  getEsgSummary,
  getTrip,
  verifyTrip,
  flagTrip,
};
