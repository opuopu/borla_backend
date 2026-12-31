import cookieParser from 'cookie-parser';
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import router from './app/routes';
import globalErrorHandler from './app/middleware/globalErrorhandler';
import notFound from './app/middleware/notfound';
import maskStaffPhones from './app/middleware/maskStaffPhones';
import { paymentPagesRoutes } from '@app/modules/payments/payment.pages.route';
import { referralLandingRoutes } from '@app/modules/referrals/referral.landing';
import { accountDeletionPageRoutes } from '@app/modules/users/accountDeletion.page';
import config from './app/config';
import { protectUploads } from './app/utils/signedFiles';
import { serveUploadObjects } from './app/utils/uploadObjects';
import { uploadHeaders } from './app/utils/uploadHeaders';
import { correlationMiddleware } from './app/utils/requestContext';
import {
  apiRateLimiter,
  AUTH_LIMITED_PATHS,
  authRateLimiter,
  corsOptions,
  helmetMiddleware,
  jsonBodyLimit,
} from './app/middleware/security';

const app: Application = express();

// Behind a proxy/ingress set TRUST_PROXY (e.g. 1) so rate limits see the real
// client IP. Unset = trust nothing, so X-Forwarded-For cannot be spoofed.
if (config.trust_proxy) {
  const hops = Number(config.trust_proxy);
  app.set(
    'trust proxy',
    Number.isInteger(hops) ? hops : config.trust_proxy === 'true',
  );
}
app.disable('x-powered-by');
// P1-FND-2: X-Correlation-Id on every request (job_event tracing).
app.use(correlationMiddleware);
app.use(helmetMiddleware);
app.use(cors(corsOptions()));

// KYC uploads need a signed link (P0-SEC-5); check before static serving.
app.use(protectUploads);
// SEC-FIX-3: nosniff + sandbox CSP on uploads, non-images as downloads.
app.use(uploadHeaders);
app.use(express.static('public'));
app.use('/public', express.static('public'));
// Uploads kept in S3 (older ones are still on the disk, served above).
app.use(serveUploadObjects);
app.set('view engine', 'ejs');
app.set('views', 'public/ejs');

//parsers (files go through multer, so JSON stays small; was 500 MB, K14)
app.use(express.json({ limit: jsonBodyLimit }));
app.use(express.urlencoded({ limit: jsonBodyLimit, extended: true }));
app.use(cookieParser());

app.use('/api/v1', apiRateLimiter);
app.use(AUTH_LIMITED_PATHS, authRateLimiter);
// P2-CX-2 (CD-85): staff responses carry masked customer and rider phones.
app.use('/api/v1', maskStaffPhones);
app.use('/api/v1', router);
app.get('/', (req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    message: 'Borla Backend API is running',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

app.use('/', paymentPagesRoutes);
// MA-REF-LINK: public invite page `/r/:code`.
app.use('/', referralLandingRoutes);
// STORE-2: public page `/delete-account` (Google Play account deletion).
app.use('/', accountDeletionPageRoutes);

app.use(globalErrorHandler);

//Not Found
app.use(notFound);
export default app;
