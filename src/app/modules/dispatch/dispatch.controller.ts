import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { dispatchServices } from './dispatch.service';
import { dispatchJobServices } from './dispatch.jobs.service';
import { listOffers, releaseRider } from './dispatch.offers.service';
import { bookingServices } from '../bookings/booking.service';
import { getAccess } from '../access/access.middleware';
import { sendManualOffer as sendManualOfferService } from './dispatch.manual';
import {
  cancelPausedJob,
  decideEta,
  extendEtaByStaff,
  proposeEta,
  resumeReassignment,
} from './dispatch.late.service';

const getMyState = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchServices.getRiderState(req.user.userId);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Rider state retrieved successfully',
    data: result,
  });
});

const setMyState = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchServices.setRiderAvailability(
    req.user.userId,
    req.body.state,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: `You are now ${result.state}`,
    data: result,
  });
});

const getRiderState = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchServices.getRiderState(String(req.params.id));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Rider state retrieved successfully',
    data: result,
  });
});

const explainJobEligibility = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchServices.explainJobEligibility(
    String(req.params.id),
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Rider eligibility retrieved successfully',
    data: result,
  });
});

// AP-15d: Operations offers the job to one chosen, eligible rider.
const sendManualOffer = catchAsync(async (req: Request, res: Response) => {
  const access = getAccess(res);
  const result = await sendManualOfferService(
    {
      bookingId: String(req.params.id),
      riderId: req.body.riderId,
      reason: req.body.reason,
      actor: { userId: req.user.userId, role: String(req.user.role) },
      access,
    },
    (id, manual) => bookingServices.processRiderSearch(id, manual) as never,
  );
  sendResponse(res, {
    statusCode: result.duplicate ? httpStatus.OK : httpStatus.CREATED,
    success: true,
    message: result.duplicate
      ? 'This rider already holds a live offer for the job'
      : 'Offer sent to the rider',
    data: result,
  });
});

const listJobs = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchJobServices.listJobs(req.query as never);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Jobs retrieved successfully',
    meta: result.meta,
    data: result.data,
  });
});

const getJob = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchJobServices.getJob(String(req.params.ref));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Job retrieved successfully',
    data: result,
  });
});

const listJobOffers = catchAsync(async (req: Request, res: Response) => {
  const result = await listOffers(String(req.params.id));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Offers retrieved successfully',
    data: result,
  });
});

// Operations removes the assigned rider before arrival; the job is re-matched
// with the same Job ID (P1-DSP-2, CD-14).
const releaseJobRider = catchAsync(async (req: Request, res: Response) => {
  const result = await releaseRider({
    bookingId: String(req.params.id),
    actor: { type: 'staff', id: req.user.userId },
    reason: req.body.reason,
  });
  if (result.searching) {
    await bookingServices.processRiderSearch(result.bookingId).catch(() => undefined);
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: result.paused
      ? 'Rider released; automatic reassignment is paused for review (3 different riders dropped this job)'
      : result.searching
        ? 'Rider released; matching restarted with the same Job ID'
        : 'Rider released; the search time had ended',
    data: result,
  });
});

// P1-DSP-3: late rider (CD-38) and repeated drops (CD-57).
const proposeJobEta = catchAsync(async (req: Request, res: Response) => {
  const result = await proposeEta(
    String(req.params.id),
    req.user.userId,
    req.body.minutes,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'New ETA sent to the customer for approval',
    data: result,
  });
});

const decideJobEta = catchAsync(async (req: Request, res: Response) => {
  const result = await decideEta(
    String(req.params.id),
    req.user.userId,
    req.body.accept,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: req.body.accept ? 'New ETA accepted' : 'New ETA declined',
    data: result,
  });
});

const extendJobEta = catchAsync(async (req: Request, res: Response) => {
  const result = await extendEtaByStaff(
    String(req.params.id),
    req.user.userId,
    req.body.minutes,
    req.body.reason,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'ETA extended',
    data: result,
  });
});

const resumeJob = catchAsync(async (req: Request, res: Response) => {
  const result = await resumeReassignment(
    String(req.params.id),
    req.user.userId,
    req.body.note,
    req.body.extendValidity ?? true,
  );
  await bookingServices.processRiderSearch(result.bookingId).catch(() => undefined);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Automatic reassignment resumed with the same Job ID',
    data: result,
  });
});

const cancelPausedJobUnassigned = catchAsync(async (req: Request, res: Response) => {
  const result = await cancelPausedJob(
    String(req.params.id),
    req.user.userId,
    req.body.reason,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Job cancelled; a paid job is refunded automatically',
    data: result,
  });
});

const setRiderVehicle = catchAsync(async (req: Request, res: Response) => {
  const { vehicleType, ...ratings } = req.body;
  const id = String(req.params.id);
  let result;
  if (vehicleType !== undefined) {
    result = await dispatchServices.setRiderVehicleType(id, vehicleType);
  }
  if (Object.keys(ratings).length > 0) {
    result = await dispatchServices.setRiderVehicleRatings(id, ratings);
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Vehicle updated',
    data: result,
  });
});

const setMyVehicleFull = catchAsync(async (req: Request, res: Response) => {
  const result = await dispatchServices.setVehicleFull(req.user.userId, req.body.full);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: req.body.full ? 'Vehicle marked full' : 'Vehicle no longer marked full',
    data: result,
  });
});

export const dispatchControllers = {
  proposeJobEta,
  decideJobEta,
  extendJobEta,
  resumeJob,
  cancelPausedJobUnassigned,
  setRiderVehicle,
  setMyVehicleFull,
  listJobOffers,
  releaseJobRider,
  listJobs,
  getJob,
  getMyState,
  setMyState,
  getRiderState,
  explainJobEligibility,
  sendManualOffer,
};
