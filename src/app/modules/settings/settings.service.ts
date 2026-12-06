import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import {
  BACKDATE_TOLERANCE_MS,
  GLOBAL_ZONE_KEY,
  MAX_SCHEDULE_AHEAD_MS,
  SETTINGS,
  SETTINGS_CACHE_MS,
  SETTING_KEYS,
  governanceOf,
  SettingKey,
  SettingValue,
  isSettingKey,
} from './settings.constants';
import {
  IPublishSettingPayload,
  IPublishSettingOptions,
  ISettingActor,
} from './settings.interface';

type SettingRow = {
  key: string;
  zoneKey: string;
  version: number;
  value: unknown;
  effectiveFrom: Date;
};

export type ResolvedSetting = {
  value: SettingValue;
  source: 'zone' | 'global' | 'default';
  version: number | null;
  effectiveFrom: Date | null;
};

const zoneKeyOf = (zoneId?: string | null) => zoneId || GLOBAL_ZONE_KEY;

// Latest version that is already effective at `at`. Rows are append-only, so
// "latest" is the newest effectiveFrom, then the highest version.
const pickEffective = (rows: SettingRow[], at: Date) =>
  rows
    .filter(r => r.effectiveFrom.getTime() <= at.getTime())
    .sort(
      (a, b) =>
        b.effectiveFrom.getTime() - a.effectiveFrom.getTime() ||
        b.version - a.version,
    )[0];

// Stored values are validated against the registry again on read, so a row
// written before a rule was tightened can never feed an invalid value into
// dispatch or money code: it is skipped and the previous valid version (or
// the next level) applies.
const validRows = (key: SettingKey, rows: SettingRow[]) =>
  rows.filter(r => {
    if (SETTINGS[key].schema.safeParse(r.value).success) return true;
    // Only identifiers: settings hold no personal data, but keep it terse.
    console.error('ALERT INVALID_SYSTEM_SETTING skipped', {
      key: r.key,
      zoneKey: r.zoneKey,
      version: r.version,
    });
    return false;
  });

const resolveFromRows = (
  key: SettingKey,
  rows: SettingRow[],
  zoneId: string | undefined,
  at: Date,
): ResolvedSetting => {
  const own = validRows(
    key,
    rows.filter(r => r.key === key),
  );
  if (zoneId && SETTINGS[key].zoneOverridable) {
    const zoneRow = pickEffective(
      own.filter(r => r.zoneKey === zoneId),
      at,
    );
    if (zoneRow) {
      return {
        value: zoneRow.value as SettingValue,
        source: 'zone',
        version: zoneRow.version,
        effectiveFrom: zoneRow.effectiveFrom,
      };
    }
  }
  const globalRow = pickEffective(
    own.filter(r => r.zoneKey === GLOBAL_ZONE_KEY),
    at,
  );
  if (globalRow) {
    return {
      value: globalRow.value as SettingValue,
      source: 'global',
      version: globalRow.version,
      effectiveFrom: globalRow.effectiveFrom,
    };
  }
  return {
    value: SETTINGS[key].default,
    source: 'default',
    version: null,
    effectiveFrom: null,
  };
};

const loadRows = (keys: SettingKey[], zoneId?: string) =>
  prisma.systemSetting.findMany({
    where: {
      key: { in: keys },
      zoneKey: { in: zoneId ? [GLOBAL_ZONE_KEY, zoneId] : [GLOBAL_ZONE_KEY] },
    },
    select: {
      key: true,
      zoneKey: true,
      version: true,
      value: true,
      effectiveFrom: true,
    },
  }) as Promise<SettingRow[]>;

const resolveSetting = async (
  key: SettingKey,
  zoneId?: string,
  at: Date = new Date(),
): Promise<ResolvedSetting> =>
  resolveFromRows(key, await loadRows([key], zoneId), zoneId, at);

// ---- cached read for request paths -------------------------------------

const cache = new Map<string, { value: SettingValue; expires: number }>();

// E2E-54: a miss loads every key of that zone in one query (a cold accept
// made 27 single-key reads); concurrent misses share the same load.
const loading = new Map<string, Promise<void>>();

export const clearSettingsCache = () => {
  cache.clear();
  loading.clear();
};

const fillCache = (zone: string | undefined) => {
  const zoneKey = zoneKeyOf(zone);
  let load = loading.get(zoneKey);
  if (!load) {
    const started: Promise<void> = loadRows(SETTING_KEYS, zone)
      .then(rows => {
        // A cache cleared meanwhile (a publish) must not be refilled with
        // rows read before it.
        if (loading.get(zoneKey) !== started) return;
        const now = new Date();
        const expires = Date.now() + SETTINGS_CACHE_MS;
        for (const k of SETTING_KEYS) {
          if (zone && !SETTINGS[k].zoneOverridable) continue;
          cache.set(`${k}|${zoneKey}`, { value: resolveFromRows(k, rows, zone, now).value, expires });
        }
      })
      .finally(() => {
        if (loading.get(zoneKey) === started) loading.delete(zoneKey);
      });
    loading.set(zoneKey, started);
    load = started;
  }
  return load;
};

/**
 * Effective value of a setting (zone override, else global, else default).
 * Cached per process for SETTINGS_CACHE_MS. A database error does not fall
 * back to the default: callers must not run a money or dispatch rule on a
 * value that may not be the published one.
 */
export const getSetting = async <K extends SettingKey>(
  key: K,
  zoneId?: string,
): Promise<(typeof SETTINGS)[K]['default']> => {
  const zone = SETTINGS[key].zoneOverridable ? zoneId : undefined;
  const cacheKey = `${key}|${zoneKeyOf(zone)}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expires > Date.now()) {
    return hit.value as (typeof SETTINGS)[K]['default'];
  }
  await fillCache(zone);
  const filled = cache.get(cacheKey);
  if (filled) return filled.value as (typeof SETTINGS)[K]['default'];
  // The cache was cleared during the load (a publish): read this key itself.
  const { value } = await resolveSetting(key, zone);
  return value as (typeof SETTINGS)[K]['default'];
};

// ---- admin API ----------------------------------------------------------

const assertZone = async (zoneId: string) => {
  const zone = await prisma.zone.findFirst({
    where: { id: zoneId, isDeleted: false },
    select: { id: true },
  });
  if (!zone) throw new AppError(httpStatus.NOT_FOUND, 'Zone not found');
};

const assertKey = (key: string): SettingKey => {
  if (!isSettingKey(key)) {
    throw new AppError(httpStatus.NOT_FOUND, 'Unknown setting');
  }
  return key;
};

const listSettings = async (zoneId?: string) => {
  if (zoneId) await assertZone(zoneId);
  const rows = await loadRows(SETTING_KEYS, zoneId);
  const now = new Date();
  return SETTING_KEYS.map(key => {
    const def = SETTINGS[key];
    const effective = resolveFromRows(key, rows, zoneId, now);
    // Versions already published that become effective later.
    const scheduled = rows
      .filter(
        r =>
          r.key === key &&
          r.effectiveFrom.getTime() > now.getTime() &&
          (r.zoneKey === GLOBAL_ZONE_KEY ||
            (def.zoneOverridable && r.zoneKey === zoneId)),
      )
      .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())
      .map(r => ({
        value: r.value,
        zoneKey: r.zoneKey,
        version: r.version,
        effectiveFrom: r.effectiveFrom,
      }));
    return {
      key,
      description: def.description,
      unit: def.unit,
      zoneOverridable: def.zoneOverridable,
      governance: governanceOf(key),
      default: def.default,
      source: def.source,
      effective,
      scheduled,
    };
  });
};

const getHistory = async (rawKey: string, zoneId?: string) => {
  const key = assertKey(rawKey);
  return prisma.systemSetting.findMany({
    where: { key, zoneKey: zoneKeyOf(zoneId) },
    orderBy: [{ version: 'desc' }],
    take: 100,
  });
};

const MAX_VERSION_RETRIES = 3;

/**
 * Payout minimum must stay at or below the daily maximum from the new
 * version's effectiveFrom onward, including every version of either key that
 * is already scheduled for later.
 */
const assertPayoutPair = async (
  key: 'payout.minimumAmount' | 'payout.maximumPerDay',
  value: number,
  effectiveFrom: Date,
) => {
  const keys: SettingKey[] = ['payout.minimumAmount', 'payout.maximumPerDay'];
  const rows = await loadRows(keys);
  const candidate: SettingRow = {
    key,
    zoneKey: GLOBAL_ZONE_KEY,
    version: Number.MAX_SAFE_INTEGER,
    value,
    effectiveFrom,
  };
  const all = [...rows, candidate];
  const points = [
    effectiveFrom,
    ...rows
      .filter(r => r.effectiveFrom.getTime() > effectiveFrom.getTime())
      .map(r => r.effectiveFrom),
  ];
  for (const at of points) {
    const min = resolveFromRows('payout.minimumAmount', all, undefined, at)
      .value as number;
    const max = resolveFromRows('payout.maximumPerDay', all, undefined, at)
      .value as number;
    if (min > max) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Payout minimum cannot be above the daily maximum (now or at a scheduled change)',
      );
    }
  }
};

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string })?.code === 'P2002';

/**
 * Checks a publish request exactly as publishSetting does (key, zone, value
 * rule, effectiveFrom window) without writing. Used by the propose flow so a
 * proposal that could never publish is refused up front.
 */
const validatePublish = async (
  rawKey: string,
  payload: Pick<IPublishSettingPayload, 'value' | 'zoneId' | 'effectiveFrom'>,
) => {
  const key = assertKey(rawKey);
  const def = SETTINGS[key];
  const zoneId = payload.zoneId || undefined;

  if (zoneId && !def.zoneOverridable) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This setting has no zone override',
    );
  }
  if (zoneId) await assertZone(zoneId);

  const parsed = def.schema.safeParse(payload.value);
  if (!parsed.success) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Invalid value: ${parsed.error.issues[0]?.message ?? 'rejected'}`,
    );
  }
  const value = parsed.data as SettingValue;

  const now = Date.now();
  const requested = payload.effectiveFrom
    ? new Date(payload.effectiveFrom).getTime()
    : now;
  if (requested < now - BACKDATE_TOLERANCE_MS) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'effectiveFrom cannot be in the past',
    );
  }
  if (requested > now + MAX_SCHEDULE_AHEAD_MS) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'effectiveFrom cannot be more than a year ahead',
    );
  }
  // Never stored earlier than now: every version already in effect has
  // effectiveFrom <= now, so a new version always takes over from them (a
  // small clock-skew allowance must not let it lose to the current one).
  const effectiveFrom = new Date(Math.max(requested, now));

  if (key === 'payout.minimumAmount' || key === 'payout.maximumPerDay') {
    await assertPayoutPair(key, value as number, effectiveFrom);
  }
  return { key, zoneId, value, effectiveFrom };
};

/** Newest stored version number of a key and zone (0 = never published). */
const latestVersion = async (key: SettingKey, zoneId?: string) => {
  const last = await prisma.systemSetting.findFirst({
    where: { key, zoneKey: zoneKeyOf(zoneId) },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  return last?.version ?? 0;
};

/**
 * Publishes a new version. Never updates or deletes an earlier row. The value
 * is validated against the registry; effectiveFrom defaults to now and may be
 * in the future (scheduled) but not in the past. Governance (who may call
 * this for which key) is enforced by the caller: technical keys directly, the
 * others only from an approved request (settings.governance.ts).
 * `options.expectedVersion` refuses the publish when the newest version is
 * not that one (approved proposals).
 */
const publishSetting = async (
  rawKey: string,
  payload: IPublishSettingPayload,
  actor: ISettingActor,
  options: IPublishSettingOptions = {},
) => {
  const { key, zoneId, value, effectiveFrom } = await validatePublish(
    rawKey,
    payload,
  );

  const zoneKey = zoneKeyOf(zoneId);
  const previous = await resolveSetting(key, zoneId, effectiveFrom);

  for (let attempt = 1; ; attempt++) {
    const last = await prisma.systemSetting.findFirst({
      where: { key, zoneKey },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    if (
      options.expectedVersion !== undefined &&
      (last?.version ?? 0) !== options.expectedVersion
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'The setting changed after this proposal was made; propose it again',
        '',
        'SETTING_VERSION_MOVED',
      );
    }
    try {
      const row = await prisma.systemSetting.create({
        data: {
          key,
          zoneKey,
          version: (last?.version ?? 0) + 1,
          value,
          previousValue: previous.value,
          effectiveFrom,
          reason: payload.reason,
          changedById: actor.userId,
          changedByRole: actor.role,
          approvalRequestId: options.approvalRequestId ?? null,
          proposedById: options.proposedById ?? null,
        },
      });
      clearSettingsCache();
      return row;
    } catch (error) {
      // Two publishes raced for the same version: the unique index rejected
      // one; read the latest version again.
      if (isUniqueViolation(error) && attempt < MAX_VERSION_RETRIES) continue;
      if (isUniqueViolation(error)) {
        throw new AppError(
          httpStatus.CONFLICT,
          'Setting changed at the same time; try again',
        );
      }
      throw error;
    }
  }
};

export const settingsServices = {
  getSetting,
  resolveSetting,
  listSettings,
  getHistory,
  publishSetting,
  validatePublish,
  latestVersion,
  clearSettingsCache,
};
