import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { person360Services } from './person360.service';
import { REVEAL_KEYS, VIEW_KEYS } from './person360.masking';
import { COACHING_KEY, coachingNoteZodSchema } from './person360.coaching';
import validateRequest from '../../middleware/validateRequest';
import { z } from 'zod';

const revealZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id') }),
  body: z.object({ reason: z.string().trim().min(5).max(500) }).strict(),
});

const revealRoute = (isRider: boolean) => [
  requirePermission(...REVEAL_KEYS),
  validateRequest(revealZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await person360Services.revealPersonPhone(
      String(req.params.id), isRider, req.body.reason, ctxOf(req, res),
    );
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Phone number revealed', data });
  }),
] as const;

const ctxOf = (req: Request, res: Response) => ({
  access: getAccess(res),
  ip: req.ip ?? null,
});

const customerRouter = Router();
customerRouter.get(
  '/:id/360',
  requirePermission(...VIEW_KEYS),
  catchAsync(async (req, res) => {
    const data = await person360Services.getCustomer360(String(req.params.id), ctxOf(req, res));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Customer 360', data });
  }),
);

// P2-SUP-8 (CD-85): reason-logged phone reveal.
customerRouter.post('/:id/reveal-phone', ...revealRoute(false));

const riderRouter = Router();
riderRouter.get(
  '/:id/360',
  requirePermission(...VIEW_KEYS),
  catchAsync(async (req, res) => {
    const data = await person360Services.getRider360(String(req.params.id), ctxOf(req, res));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Rider 360', data });
  }),
);

riderRouter.post('/:id/reveal-phone', ...revealRoute(true));

// AP-16b: coaching notes (read through the Rider 360; no edit or delete).
riderRouter.post(
  '/:id/coaching-notes',
  requirePermission(COACHING_KEY),
  validateRequest(coachingNoteZodSchema),
  catchAsync(async (req, res) => {
    const data = await person360Services.addCoachingNote(String(req.params.id), req.body, ctxOf(req, res));
    sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Coaching note added', data });
  }),
);

// P2-CX-2 (CD-85): reveal handlers mounted on the users, rider verification and
// bookings routers (POST /:id/reveal-phone). Same reason rule, limit and audit.
const idParam = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id') });
const bookingRevealZodSchema = z.object({
  params: idParam,
  body: z
    .object({ reason: z.string().trim().min(5).max(500), party: z.enum(['customer', 'rider']) })
    .strict(),
});

const userRevealRoute = (via: 'user' | 'rider_verification') => [
  requirePermission(...REVEAL_KEYS),
  validateRequest(revealZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await person360Services.revealUserPhone(String(req.params.id), req.body.reason, ctxOf(req, res), {
      via,
      riderOnly: via === 'rider_verification',
    });
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Phone number revealed', data });
  }),
] as const;

export const userPhoneRevealRoute = userRevealRoute('user');
export const riderVerificationPhoneRevealRoute = userRevealRoute('rider_verification');
export const bookingPhoneRevealRoute = [
  requirePermission(...REVEAL_KEYS),
  validateRequest(bookingRevealZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await person360Services.revealBookingPhone(
      String(req.params.id), req.body.party, req.body.reason, ctxOf(req, res),
    );
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Phone number revealed', data });
  }),
] as const;

export const customer360Routes = customerRouter;
export const rider360Routes = riderRouter;
