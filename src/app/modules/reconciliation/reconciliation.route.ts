// P2-FIN-1 / CD-28: reconciliation and daily close endpoints.
//   reads and exception notes: finance.reports (FAN X; FAP, FND, EXE, AUD view)
//   uploads and re-run:        finance.reports:do (FAN)
//   close (maker):             finance.close:prepare (FAN), then the approval
//                              request is decided in /approvals (FAP, or the
//                              Founder / a deputy when exceptions are open).
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import multer from 'multer';
import { z } from 'zod';
import AppError from '../../error/AppError';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { CSV_MAX_BYTES } from './reconciliation.csv';
import { executeClose, reconciliationServices } from './reconciliation.service';

registerApprovalExecutor('finance.daily_close', executeClose);
registerApprovalExecutor('finance.daily_close_override', executeClose);

const router = Router();
const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

const READ = requirePermission('finance.reports:view');
const WRITE = requirePermission('finance.reports:do');
const PREPARE = requirePermission('finance.close:prepare');

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const staffOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});

// In memory only (never written to disk): at most 5 MB, one file.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CSV_MAX_BYTES, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    const okType = /^(text\/csv|text\/plain|application\/csv|application\/vnd\.ms-excel|application\/octet-stream)$/.test(file.mimetype);
    if (okType && /\.csv$/i.test(file.originalname)) return cb(null, true);
    cb(new AppError(httpStatus.BAD_REQUEST, 'Upload a .csv file'));
  },
});

const handleUpload = (source: 'provider' | 'bank') =>
  catchAsync(async (req: Request, res: Response) => {
    const file = req.file;
    if (!file) throw new AppError(httpStatus.BAD_REQUEST, 'Attach the CSV in the "file" field');
    ok(res, 'Statement saved', await reconciliationServices.uploadStatement(String(req.params.date), source, file.buffer, staffOf(req)));
  });

router.get(
  '/runs',
  READ,
  validateRequest(z.object({ query: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).passthrough() })),
  catchAsync(async (req: Request, res: Response) =>
    ok(res, 'Reconciliation runs retrieved successfully', await reconciliationServices.listRuns(Number((req.query as Record<string, string>).limit ?? 31))),
  ),
);

router.get(
  '/runs/:date',
  READ,
  validateRequest(z.object({ params: z.object({ date }) })),
  catchAsync(async (req: Request, res: Response) =>
    ok(res, 'Reconciliation run retrieved successfully', await reconciliationServices.getRun(String(req.params.date))),
  ),
);

/** Finance re-runs an open day (also creates the run when the nightly job has not). */
router.post(
  '/runs/:date/rerun',
  WRITE,
  validateRequest(z.object({ params: z.object({ date }) })),
  catchAsync(async (req: Request, res: Response) =>
    ok(res, 'Reconciliation run finished', await reconciliationServices.runReconciliation(String(req.params.date), { by: staffOf(req).userId })),
  ),
);

router.post('/runs/:date/provider-statement', WRITE, validateRequest(z.object({ params: z.object({ date }) })), upload.single('file'), handleUpload('provider'));
router.post('/runs/:date/bank-statement', WRITE, validateRequest(z.object({ params: z.object({ date }) })), upload.single('file'), handleUpload('bank'));

/** Maker: prepare the close; the checker decides it in /approvals. */
router.post(
  '/runs/:date/close',
  PREPARE,
  validateRequest(
    z.object({
      params: z.object({ date }),
      body: z
        .object({
          idempotencyKey: z.string().min(8).max(100),
          note: z.string().trim().min(10).max(1000),
          override: z.boolean().optional(),
        })
        .strict(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const r = await reconciliationServices.prepareClose(String(req.params.date), req.body, staffOf(req), getAccess(res));
    ok(res, 'Close prepared; waiting for approval', r, r.created ? httpStatus.CREATED : httpStatus.OK);
  }),
);

router.patch(
  '/exceptions/:id',
  WRITE,
  validateRequest(
    z.object({
      params: z.object({ id: z.string().min(5).max(300) }),
      body: z
        .object({
          status: z.enum(['open', 'explained', 'corrected']),
          note: z.string().trim().min(10).max(1000),
          correctionApprovalId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
        })
        .strict(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) =>
    ok(res, 'Exception updated', await reconciliationServices.updateException(String(req.params.id), req.body, staffOf(req))),
  ),
);

export const reconciliationRoutes = router;
