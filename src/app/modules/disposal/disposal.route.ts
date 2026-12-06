import { Router } from 'express';
import multer from 'multer';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import { USER_ROLE } from '../users/user.constants';
import { requirePermission } from '../access/access.middleware';
import { disposalControllers } from './disposal.controller';
import { disposalValidations } from './disposal.validation';
import { EVIDENCE_MAX_BYTES, MAX_APPEAL_PHOTOS } from './disposal.constants';

const router = Router();
const VIEW = requirePermission('disposal.evidence:view', 'jobs.view:view');
const DECIDE = requirePermission('disposal.evidence:do');

// Memory storage: the S3 helper uploads the buffer. Photo: images only
// (in-app camera, disposal-proof.md section 5); receipt: image or PDF.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: EVIDENCE_MAX_BYTES, files: 2 },
  fileFilter: (_req, file, cb) => {
    const image = /^image\/(png|jpe?g|webp)$/.test(file.mimetype);
    const pdf =
      file.fieldname === 'receipt' && file.mimetype === 'application/pdf';
    if (image || pdf) return cb(null, true);
    cb(new AppError(httpStatus.BAD_REQUEST, 'Unsupported file type'));
  },
});

// Appeal photos: images only, up to 3 of 5 MB each.
const appealUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: EVIDENCE_MAX_BYTES, files: MAX_APPEAL_PHOTOS },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(png|jpe?g|webp)$/.test(file.mimetype)) return cb(null, true);
    cb(new AppError(httpStatus.BAD_REQUEST, 'Unsupported file type'));
  },
});

// Rider
router.post(
  '/',
  auth(USER_ROLE.rider),
  validateRequest(disposalValidations.startTripZodSchema),
  disposalControllers.startTrip,
);
router.get('/me/active', auth(USER_ROLE.rider), disposalControllers.getMyActiveTrip);
router.get(
  '/me/:id',
  auth(USER_ROLE.rider),
  validateRequest(disposalValidations.idParamZodSchema),
  disposalControllers.getMyTrip,
);
router.patch(
  '/:id/arrive',
  auth(USER_ROLE.rider),
  validateRequest(disposalValidations.arriveZodSchema),
  disposalControllers.arrive,
);
router.post(
  '/:id/evidence',
  auth(USER_ROLE.rider),
  upload.fields([
    { name: 'photo', maxCount: 1 },
    { name: 'receipt', maxCount: 1 },
  ]),
  validateRequest(disposalValidations.evidenceZodSchema),
  disposalControllers.submitEvidence,
);
// MA-6d0: extra photo while flagged; never clears a flag or releases a hold.
router.post(
  '/:id/extra-evidence',
  auth(USER_ROLE.rider),
  upload.fields([{ name: 'photo', maxCount: 1 }]),
  validateRequest(disposalValidations.extraEvidenceZodSchema),
  disposalControllers.addEvidence,
);
// MA-6d0: appeal a flag (statement 10-1000 chars, up to 3 photos).
router.post(
  '/:id/appeal',
  auth(USER_ROLE.rider),
  appealUpload.array('photos', MAX_APPEAL_PHOTOS),
  validateRequest(disposalValidations.appealZodSchema),
  disposalControllers.appeal,
);
router.patch(
  '/:id/complete',
  auth(USER_ROLE.rider),
  validateRequest(disposalValidations.idParamZodSchema),
  disposalControllers.resumePickup,
);

// Staff: P1-FND-3 permissions (Compliance reviews flagged evidence).
router.get(
  '/',
  VIEW,
  validateRequest(disposalValidations.listTripsZodSchema),
  disposalControllers.listTrips,
);
router.get(
  '/admin/esg-summary',
  VIEW,
  validateRequest(disposalValidations.esgSummaryZodSchema),
  disposalControllers.getEsgSummary,
);
router.get(
  '/:id',
  VIEW,
  validateRequest(disposalValidations.idParamZodSchema),
  disposalControllers.getTrip,
);
router.patch(
  '/:id/verify',
  DECIDE,
  validateRequest(disposalValidations.verifyZodSchema),
  disposalControllers.verifyTrip,
);
router.patch(
  '/:id/flag',
  DECIDE,
  validateRequest(disposalValidations.flagZodSchema),
  disposalControllers.flagTrip,
);

export const disposalRoutes = router;
