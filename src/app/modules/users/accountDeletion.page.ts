// STORE-2: public page `/delete-account` (Google Play requires a web way to ask
// for deletion). The form opens a support case; it never deletes anything.
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  apiRateLimiter,
  deletionRequestLimiter,
} from '../../middleware/security';
import { canonicalPhone } from '../../utils/phone';
import { createDeletionRequestCase } from '../supportCases/supportCase.deletion';

const PHONE = /^\+?[\d\s()-]{7,20}$/;
const isEmail = (value: string) => z.email().safeParse(value).success;

export const deletionRequestSchema = z.object({
  contact: z
    .string()
    .trim()
    .max(120)
    .refine(
      v => isEmail(v) || (PHONE.test(v) && v.replace(/\D/g, '').length >= 7),
    ),
  message: z.string().trim().max(1000).optional(),
});

const render = (
  res: Response,
  status: number,
  view: { sent?: boolean; error?: string; contact?: string; message?: string },
) => {
  res.set('Cache-Control', 'no-store');
  res.status(status).render('accountDeletion', {
    sent: false,
    error: '',
    contact: '',
    message: '',
    ...view,
  });
};

const submit = async (req: Request, res: Response) => {
  const parsed = deletionRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const { contact, message } = req.body ?? {};
    render(res, 400, {
      error:
        'Enter the email address or phone number of your account. The message can be up to 1000 characters.',
      contact: typeof contact === 'string' ? contact.slice(0, 120) : '',
      message: typeof message === 'string' ? message.slice(0, 1000) : '',
    });
    return;
  }
  const { contact, message } = parsed.data;
  await createDeletionRequestCase({
    ...(isEmail(contact)
      ? { email: contact.toLowerCase() }
      : { phone: canonicalPhone(contact) }),
    message: message || undefined,
  });
  render(res, 200, { sent: true });
};

const router = Router();
router.get('/delete-account', apiRateLimiter, (_req, res) =>
  render(res, 200, {}),
);
router.post('/delete-account', deletionRequestLimiter, submit);

export const accountDeletionPageRoutes = router;
