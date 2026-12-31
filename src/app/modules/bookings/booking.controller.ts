import { getScheduleOptions as getScheduleOptionsData } from './booking.schedule';
import catchAsync from '../../utils/catchAsync';
import { Request, Response } from 'express';
import { pickupCoverage } from '../dispatch/dispatch.coverage';
import {
  acceptedBookingsQuerySchema,
  historyPageQuerySchema,
} from './booking.validation';
import { bookingServices } from './booking.service';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { IGetBookingsQuery } from './booking.interface';
import { toPublicUploadPath } from '@app/utils/filePathSanitizer';
import { removeStoredUploadQuietly } from '@app/utils/uploadObjects';
import { pricingServices } from '../pricing/pricing.service';
import { hazardServices } from './booking.hazard';
import { paymentMethodServices } from './booking.paymentMethod';
import { ADMIN_ROLES } from '../users/user.constants';

// P1-PRC-1: revised quotation and quote history.
// MA-8f (R16): read-only price of a re-count (assigned rider).
const previewRevisedQuote = catchAsync(async (req: Request, res: Response) => {
  const result = await pricingServices.previewRevisedQuote(
    req.params.id as string,
    req.user.userId,
    Number(req.query.bagCount),
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Revised quote preview',
    data: result,
  });
});

const proposeRevisedQuote = catchAsync(async (req: Request, res: Response) => {
  // Photos come only from the upload, never from body paths.
  const photos =
    req.files && Array.isArray(req.files)
      ? req.files.map((file: any) => toPublicUploadPath(file.path))
      : [];
  const result = await pricingServices.proposeRevisedQuote(
    req.params.id as string,
    req.user.userId,
    { bagCount: req.body.bagCount, reason: req.body.reason, photos },
  );
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Revised quote sent to the customer',
    data: result,
  });
});

// MA-6b0 (CD-32): rider hazardous-waste report (photos only from the upload).
const reportHazard = catchAsync(async (req: Request, res: Response) => {
  const photos =
    req.files && Array.isArray(req.files)
      ? req.files.map((file: any) => toPublicUploadPath(file.path))
      : [];
  const result = await hazardServices.reportHazard(
    req.params.id as string,
    req.user.userId,
    { type: req.body.type, note: req.body.note, photos },
  );
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Hazardous waste reported; the job is cancelled',
    data: result,
  });
});

// MA-6a0 (CD-37): customer switches a cash job to MoMo before paying.
const switchPaymentMethod = catchAsync(async (req: Request, res: Response) => {
  const result = await paymentMethodServices.switchPaymentMethod(
    req.params.id as string,
    req.user.userId,
    req.body.method,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Payment method switched to MoMo',
    data: result,
  });
});

// MA-9a (CD-100): the assigned rider reports the customer cannot pay cash.
const reportCashUnavailable = catchAsync(async (req: Request, res: Response) => {
  const result = await paymentMethodServices.reportCashUnavailable(
    req.params.id as string,
    req.user.userId,
    req.body?.note,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Job switched to MoMo; the customer has been asked to pay',
    data: result,
  });
});

const getHazardReport = catchAsync(async (req: Request, res: Response) => {
  const result = await hazardServices.getHazardReport(
    req.params.id as string,
    { userId: req.user.userId, role: req.user.role },
    ADMIN_ROLES,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Hazardous-waste report retrieved successfully',
    data: result,
  });
});

const decideRevisedQuote =(decision: 'accept' | 'reject') =>
  catchAsync(async (req: Request, res: Response) => {
    const result = await pricingServices.decideRevisedQuote(
      req.params.id as string,
      req.user.userId,
      req.params.quoteId as string,
      decision,
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message:
        decision === 'accept'
          ? 'Revised quote accepted'
          : 'Revised quote rejected; the original quote stays',
      data: result,
    });
  });
const withdrawRevisedQuote = catchAsync(async (req: Request, res: Response) => {
  const result = await pricingServices.withdrawRevisedQuote(
    req.params.id as string,
    req.user.userId,
    req.params.quoteId as string,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Revised quote withdrawn; the original quote stays',
    data: result,
  });
});
const acceptRevisedQuote = decideRevisedQuote('accept');
const rejectRevisedQuote = decideRevisedQuote('reject');

const listQuotes = catchAsync(async (req: Request, res: Response) => {
  const result = await pricingServices.listQuotes(
    req.params.id as string,
    { userId: req.user.userId, role: req.user.role },
    ADMIN_ROLES,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Quotes retrieved successfully',
    data: result,
  });
});

// Create a new booking (User)
const createBooking = catchAsync(async (req: Request, res: Response) => {
  // Handle multiple uploaded files
  if (req.files && Array.isArray(req.files)) {
    req.body.wasteImages = req.files.map((file: any) =>
      toPublicUploadPath(file.path),
    );
  }

  const result = await bookingServices.createBooking(req.user.userId, req.body);

  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message:
      result?.riderSearchStatus === 'scheduled'
        ? 'Booking scheduled. We will start finding a rider shortly before your pickup time.'
        : 'Booking created successfully. Finding you a nearby rider...',
    data: result,
  });
});

// MA-5e2: scheduling rules and bookable slots for the app.
const getScheduleOptions = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Schedule options retrieved',
    data: await getScheduleOptionsData(),
  });
});

const deleteBooking = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.deleteBooking(
    req.params.id as string,
    req.user.userId,
  );

  if (!result) {
    return sendResponse(res, {
      statusCode: httpStatus.NOT_FOUND,
      success: false,
      message: 'Booking not found',
      data: null,
    });
  }

  if (result.wasteImages) {
    await Promise.all(result.wasteImages.map(removeStoredUploadQuietly));
  }

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Booking deleted successfully',
    data: result,
  });
});

// Get available bookings for riders
const getAvailableBookings = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.getAvailableBookingsForRider(
    req.user.userId,
    req.query as unknown as IGetBookingsQuery,
  );

  const message = !result.bookings.length
    ? 'No bookings available in your area'
    : 'Available bookings retrieved successfully';

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message,
    data: result.bookings,
    meta: result.meta,
  });
});

// Get user's own bookings
const getMyBookings = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.getMyBookings(
    req.user.userId,
    req.query as unknown as IGetBookingsQuery,
  );

  const message = !result.bookings.length
    ? 'No bookings found'
    : 'Bookings retrieved successfully';

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message,
    data: result.bookings,
    meta: result.meta,
  });
});

const getAcceptedBookings = catchAsync(async (req: Request, res: Response) => {
  const query = acceptedBookingsQuerySchema.parse(req.query);
  const result = await bookingServices.getAcceptedBookings(
    req.user.userId,
    query,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Accepted bookings retrieved successfully',
    data: result.data,
    meta: result.meta,
  });
});

// Get rider's accepted bookings
const getRiderBookings = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.getRiderBookings(
    req.user.userId,
    req.query as unknown as IGetBookingsQuery,
  );

  const message = !result.bookings.length
    ? 'No bookings found'
    : 'Bookings retrieved successfully';

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message,
    data: result.bookings,
    meta: result.meta,
  });
});

// Get booking by ID
const getBookingById = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.getBookingById(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Booking retrieved successfully',
    data: result,
  });
});

const getEstimatedBookingPrice = catchAsync(async (req: Request, res: Response) => {
  // Same fallback as create: bagCount, else binQuantity (legacy), else 1.
  const { pickupLatitude, pickupLongitude } = req.body;
  const [result, coverage] = await Promise.all([
    pricingServices.estimate(
      req.body.bagCount ?? req.body.binQuantity ?? 1,
      req.body.weight,
    ),
    // E2E-3: with the pickup point, the quote also says whether a service
    // zone covers it (a warning, never a refusal). Null = not asked or unknown.
    typeof pickupLatitude === 'number' && typeof pickupLongitude === 'number'
      ? pickupCoverage(pickupLatitude, pickupLongitude).catch(() => null)
      : null,
  ]);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Estimated booking price calculated successfully',
    data: { ...result, coverage },
  });
});

// Accept booking (Rider)
const acceptBooking = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.acceptBooking(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Booking accepted successfully',
    data: result,
  });
});

const retryRiderSearch = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.retryRiderSearch(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Rider search restarted for another two hours',
    data: result,
  });
});

const stopRiderSearch = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.stopRiderSearch(
    req.params.id as string,
    req.user.userId,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Rider search stopped successfully',
    data: result,
  });
});

// Decline booking (Rider)
const declineBooking = catchAsync(async (req: Request, res: Response) => {
  const reason = req.body?.reason || 'No reason provided';
  const result = await bookingServices.declineBooking(
    req.params.id as string,
    req.user.userId,
    reason,
    req.user.role,
    req.body?.acknowledgeFee === true,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: result.message,
    data: result,
  });
});

// Update booking status
const updateBookingStatus = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.updateBookingStatus(
    req.params.id as string,
    req.user.userId,
    req.body,
    req.user.role,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Booking status updated successfully',
    data: result,
  });
});

// Mark arrived at pickup (Rider)
const markArrivedAtPickup = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.markArrivedAtPickup(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Marked as arrived at pickup. Customer has been notified.',
    data: result,
  });
});

// Mark payment collected at pickup (Rider)
const markPaymentCollectedAtPickup = catchAsync(
  async (req: Request, res: Response) => {
    const result = await bookingServices.markPaymentCollectedAtPickup(
      req.params.id as string,
      req.user.userId,
    );

    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Payment collected at pickup. Customer has been notified.',
      data: result,
    });
  },
);

// Mark heading to station (Rider)
const markHeadingToStation = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.markHeadingToStation(
    req.params.id as string,
    req.user.userId,
    req.body.stationId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Marked as heading to station. Customer has been notified.',
    data: result,
  });
});

// Mark completed (Rider)
const markCompleted = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.markCompleted(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Marked as completed. Customer has been notified.',
    data: result,
  });
});

// Start collection (Rider)
const startCollection = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.startCollection(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Collection started successfully',
    data: result,
  });
});

// Mark arrived at dropoff (Rider)
const markArrivedAtDropoff = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.markArrivedAtDropoff(
    req.params.id as string,
    req.user.userId,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Marked as arrived at dropoff location',
    data: result,
  });
});

// Request payment (Rider)
const requestPayment = catchAsync(async (req: Request, res: Response) => {
  const result = await bookingServices.requestPayment(
    req.params.id as string,
    req.user.userId as string,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Payment requested. Customer will be notified.',
    data: result,
  });
});

const getHistoryPage = catchAsync(async (req: Request, res: Response) => {
  const query = historyPageQuerySchema.parse(req.query);
  const { meta, ...data } = await bookingServices.getHistoryPage(
    req.user.userId,
    query,
    req.user.role,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Booking history retrieved successfully',
    data,
    meta,
  });
});

const getRiderAcceptedBookingDetails = catchAsync(
  async (req: Request, res: Response) => {
    const query = acceptedBookingsQuerySchema.parse(req.query);
    const result = await bookingServices.getRiderAcceptedBookingDetails(
      req.user.userId,
      query,
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Accepted bookings retrieved successfully',
      data: result.data,
      meta: result.meta,
    });
  },
);

const giveGarbage = catchAsync(async (req: Request, res: Response) => {
  const data = await bookingServices.giveGarbage(
    req.params.id as string,
    req.user.userId,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Garbage is ready. The rider has been notified.',
    data,
  });
});
const collectGarbage = catchAsync(async (req: Request, res: Response) => {
  const data = await bookingServices.collectGarbage(
    req.params.id as string,
    req.user.userId,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Garbage collected. The customer can now pay.',
    data,
  });
});

export const bookingControllers = {
  previewRevisedQuote,
  getScheduleOptions,
  giveGarbage,
  collectGarbage,
  getRiderAcceptedBookingDetails,
  getHistoryPage,
  getAcceptedBookings,
  createBooking,
  deleteBooking,
  getAvailableBookings,
  getMyBookings,
  getRiderBookings,
  getBookingById,
  getEstimatedBookingPrice,
  proposeRevisedQuote,
  reportHazard,
  getHazardReport,
  switchPaymentMethod,
  reportCashUnavailable,
  acceptRevisedQuote,
  rejectRevisedQuote,
  withdrawRevisedQuote,
  listQuotes,
  acceptBooking,
  declineBooking,
  updateBookingStatus,
  markArrivedAtPickup,
  startCollection,
  markArrivedAtDropoff,
  requestPayment,
  retryRiderSearch,
  stopRiderSearch,
  markPaymentCollectedAtPickup,
  markHeadingToStation,
  markCompleted,
};
