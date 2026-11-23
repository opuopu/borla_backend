import { Router } from 'express';
import { bookingControllers } from './booking.controller';
import auth from '../../middleware/auth';
import { ALL_ROLES, USER_ROLE } from '../users/user.constants';
import validateRequest from '../../middleware/validateRequest';
import { bookingValidations } from './booking.validation';
import fileUpload from '../../middleware/fileUpload';
import parseData from '../../middleware/parseData';
import path from 'path';
import { bookingPhoneRevealRoute } from '../person360/person360.route';

const router = Router();

// Configure file upload for waste images
const upload = fileUpload(
  path.join(process.cwd(), 'public', 'uploads', 'waste-images'),
);

// ============================================
// USER ROUTES (for customers)
// ============================================

// Create a new booking (with waste images)
router.post(
  '/',
  auth(USER_ROLE.user, USER_ROLE.institute),
  upload.array('wasteImages', 5), // Allow up to 5 waste images
  parseData(),
  validateRequest(bookingValidations.createBookingZodSchema),
  bookingControllers.createBooking,
);

router.delete(
  '/:id',
  auth(USER_ROLE.user, USER_ROLE.institute),
  bookingControllers.deleteBooking,
);

router.post(
  '/estimate-price',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.estimatePriceZodSchema),
  bookingControllers.getEstimatedBookingPrice,
);

// MA-5e2: scheduled pickup rules and bookable slots (read-only, provisional).
router.get(
  '/schedule-options',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  bookingControllers.getScheduleOptions,
);

// Get terminal booking history for the authenticated customer or rider.
router.get(
  '/history',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  bookingControllers.getHistoryPage,
);

router.get(
  '/my-bookings',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.getBookingsQueryZodSchema),
  bookingControllers.getMyBookings,
);

// Restart an expired two-hour rider search. No request body is required.
router.post(
  '/:id/retry-rider-search',
  auth(USER_ROLE.user, USER_ROLE.institute),
  bookingControllers.retryRiderSearch,
);

// Stop the active two-hour rider search without cancelling the booking.
router.patch(
  '/:id/stop-rider-search',
  auth(USER_ROLE.user, USER_ROLE.institute),
  bookingControllers.stopRiderSearch,
);

// ============================================
// RIDER ROUTES
// ============================================

// Get available bookings (for riders to see pending requests in their area)
router.get(
  '/available',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.getBookingsQueryZodSchema),
  bookingControllers.getAvailableBookings,
);

// Get rider's accepted bookings
router.get(
  '/rider-accepted-bookings',
  auth(USER_ROLE.rider),
  bookingControllers.getRiderAcceptedBookingDetails,
);

router.get(
  '/accepted',
  auth(USER_ROLE.rider),
  bookingControllers.getAcceptedBookings,
);

router.get(
  '/rider-bookings',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.getBookingsQueryZodSchema),
  bookingControllers.getRiderBookings,
);

// Accept a booking (rider accepts the ride request)
router.patch(
  '/:id/accept',
  auth(USER_ROLE.rider),
  bookingControllers.acceptBooking,
);

// Decline a booking (rider declines the ride request)
router.patch(
  '/:id/decline',
  upload.none(),
  auth(USER_ROLE.rider, USER_ROLE.user, USER_ROLE.institute),
  bookingControllers.declineBooking,
);

// Mark arrived at pickup location (rider notifies customer)
router.patch(
  '/:id/arrive-pickup',
  auth(USER_ROLE.rider),
  bookingControllers.markArrivedAtPickup,
);

// P1-PRC-1: revised quotation at the door (rider re-counts in standard bags,
// with up to 5 photos); the customer accepts or rejects it.
// MA-8f (R16): read-only price of a re-count, same unit price as the quote in force.
router.get(
  '/:id/revised-quote/preview',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.revisedQuotePreviewZodSchema),
  bookingControllers.previewRevisedQuote,
);
router.post(
  '/:id/revised-quote',
  auth(USER_ROLE.rider),
  upload.array('photos', 5),
  parseData(),
  validateRequest(bookingValidations.revisedQuoteZodSchema),
  bookingControllers.proposeRevisedQuote,
);
router.patch(
  '/:id/revised-quote/:quoteId/accept',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.decideQuoteZodSchema),
  bookingControllers.acceptRevisedQuote,
);
router.patch(
  '/:id/revised-quote/:quoteId/reject',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.decideQuoteZodSchema),
  bookingControllers.rejectRevisedQuote,
);
router.patch(
  '/:id/revised-quote/:quoteId/withdraw',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.decideQuoteZodSchema),
  bookingControllers.withdrawRevisedQuote,
);
// MA-6a0 (CD-37): the customer switches a cash job to MoMo (Hubtel) before paying.
router.patch(
  '/:id/payment-method',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.paymentMethodSwitchZodSchema),
  bookingControllers.switchPaymentMethod,
);
// MA-9a (CD-100, provisional): the assigned rider reports the customer cannot pay cash;
// the job switches to MoMo and the customer is told to pay.
router.patch(
  '/:id/cash-unavailable',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.cashUnavailableZodSchema),
  bookingControllers.reportCashUnavailable,
);
// MA-6b0 (CD-32): the rider reports hazardous waste at the pickup (1-5 photos); the job is
// cancelled without a fee or penalty. Customer, rider or staff read it back.
router.post(
  '/:id/hazardous-report',
  auth(USER_ROLE.rider),
  upload.array('photos', 5),
  validateRequest(bookingValidations.hazardousReportZodSchema),
  bookingControllers.reportHazard,
);
router.get(
  '/:id/hazardous-report',
  auth(...ALL_ROLES),
  validateRequest(bookingValidations.bookingIdParamZodSchema),
  bookingControllers.getHazardReport,
);
router.get(
  '/:id/quotes',
  auth(...ALL_ROLES),
  validateRequest(bookingValidations.bookingIdParamZodSchema),
  bookingControllers.listQuotes,
);

// Mark payment collected at pickup (rider collects payment from customer)
router.patch(
  '/:id/give-garbage',
  auth(USER_ROLE.user, USER_ROLE.institute),
  validateRequest(bookingValidations.handoverZodSchema),
  bookingControllers.giveGarbage,
);
router.patch(
  '/:id/collect-garbage',
  auth(USER_ROLE.rider),
  validateRequest(bookingValidations.handoverZodSchema),
  bookingControllers.collectGarbage,
);

router.patch(
  '/:id/payment-collected',
  auth(USER_ROLE.rider),
  bookingControllers.markPaymentCollectedAtPickup,
);

// Mark heading to station (rider is heading to station location after pickup)
router.patch(
  '/:id/heading-to-station',
  upload.none(),
  validateRequest(bookingValidations.headingToStationZodSchema),
  auth(USER_ROLE.rider),
  bookingControllers.markHeadingToStation,
);

// Mark completed (rider marks booking as completed after dropoff)
router.patch(
  '/:id/completed',
  auth(USER_ROLE.rider),
  bookingControllers.markCompleted,
);

// Start waste collection (rider starts collecting waste)
// router.patch(
//   '/:id/start-collection',
//   auth(USER_ROLE.rider),
//   bookingControllers.startCollection,
// );

// Mark arrived at dropoff location (rider arrives at disposal site)
// router.patch(
//   '/:id/arrive-dropoff',
//   auth(USER_ROLE.rider),
//   bookingControllers.markArrivedAtDropoff,
// );

// Request payment from customer (rider requests payment)
// router.patch(
//   '/:id/request-payment',
//   auth(USER_ROLE.rider),
//   bookingControllers.requestPayment,
// );

// ============================================
// SHARED ROUTES (both user and rider)
// ============================================

// Get single booking by ID
router.get(
  '/:id',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  bookingControllers.getBookingById,
);

// Update booking status (for both user and rider)
router.patch(
  '/:id/status',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider),
  validateRequest(bookingValidations.updateBookingStatusZodSchema),
  bookingControllers.updateBookingStatus,
);

// P2-CX-2 (CD-85): staff reveal of the customer's or rider's number on a job
// (body: party, reason; audited, rate limited). Admin job views are in /dispatch.
router.post('/:id/reveal-phone', ...bookingPhoneRevealRoute);

export const bookingRoutes = router;
