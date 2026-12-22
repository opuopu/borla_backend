// MA-REF-LINK: public invite page `/r/:code` shared by customers and riders.
// No database access and no reward logic (CD-63): it only carries the code to
// the store (Android install referrer) or into an installed app (deep link).
import { Request, Response, Router } from 'express';
import config from '../../config';
import { apiRateLimiter } from '../../middleware/security';
import { ANDROID_STORE_URL } from '../appVersion/appVersion.service';

// Same length as signup accepts. The charset keeps the code safe in HTML and URLs.
const REFERRAL_CODE = /^[A-Za-z0-9-]{6,20}$/;
const REDIRECT_SECONDS = 3;

export const referralCodeFrom = (value: unknown): string | null =>
  typeof value === 'string' && REFERRAL_CODE.test(value)
    ? value.toUpperCase()
    : null;

export const playStoreLink = (code: string) =>
  `${ANDROID_STORE_URL}&referrer=${encodeURIComponent(`ref=${code}`)}`;

/** Empty until APP_STORE_URL is configured (the page then says so). */
const appStoreLink = () =>
  config.app_store_url?.startsWith('https://') ? config.app_store_url : '';

const renderLanding = (req: Request, res: Response) => {
  const code = referralCodeFrom(req.params.code);
  res.set('Cache-Control', 'no-store');
  res.vary('User-Agent');
  if (!code) {
    res.status(404).render('referralLanding', {
      code: null,
      playLink: '',
      appStoreLink: '',
      appLink: '',
      redirectTo: '',
      redirectSeconds: REDIRECT_SECONDS,
    });
    return;
  }

  const agent = req.get('user-agent') ?? '';
  const android = /android/i.test(agent);
  const ios = !android && /iphone|ipad|ipod/i.test(agent);
  const playLink = ios ? '' : playStoreLink(code);
  const iosLink = android ? '' : appStoreLink();
  const scheme = config.app_deep_link_scheme || 'borlaborla';

  // The page redirects after a short delay, so "Open in app" stays reachable
  // for someone who already has the app.
  res.status(200).render('referralLanding', {
    code,
    playLink,
    appStoreLink: iosLink,
    appLink: `${scheme}://ref/${code}`,
    redirectTo: android ? playLink : ios ? iosLink : '',
    redirectSeconds: REDIRECT_SECONDS,
  });
};

const router = Router();
router.get('/r/:code', apiRateLimiter, renderLanding);

export const referralLandingRoutes = router;
