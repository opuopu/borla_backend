import { getSetting } from '../settings/settings.service';

export type AppPlatform = 'android' | 'ios';

// Same Play Store listing as the Flutter app (docs: overview-and-plan.md, coexistence rule 3).
export const ANDROID_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.twentythreeitconsult.borlaborla';

/**
 * Public version gate data (MA-4a). Technical settings only: no user data. The app compares its own
 * version against these and decides required / recommended / ok.
 */
const getVersionInfo = async (platform: AppPlatform) => {
  const [minimumVersion, latestVersion, storeUrl] = await Promise.all(
    platform === 'android'
      ? [
          getSetting('app.minimumVersion.android'),
          getSetting('app.latestVersion.android'),
          Promise.resolve(ANDROID_STORE_URL),
        ]
      : [
          getSetting('app.minimumVersion.ios'),
          getSetting('app.latestVersion.ios'),
          getSetting('app.storeUrl.ios'),
        ],
  );
  return { platform, minimumVersion, latestVersion, storeUrl };
};

export const appVersionService = { getVersionInfo };
