// SEC-FIX-11: refresh-token rotation with reuse detection.
//
// Every sign-in (device) starts a family; its refresh token carries `fam` and a
// `jti`. The user row keeps one entry per live family ({fam, jti, exp}) where
// `jti` is the only token of the family that may still be used. A refresh
// swaps the token (same fam, new jti). Presenting an older jti of a known
// family is treated as theft: the family is deleted.
//
// Storage is `User.refreshFamilies` (Json, not indexed). MongoDB has no JSON
// path filters, so the write is an optimistic lock on `updatedAt`: a read-modify
// write only lands if nobody touched the user row since the read, otherwise it
// re-reads and re-evaluates (so two refreshes with the same token cannot both
// win; the loser sees a jti that is no longer current).
import crypto from 'crypto';
import httpStatus from 'http-status';
import prisma from 'app/shared/prisma';
import AppError from 'app/error/AppError';

export const MAX_REFRESH_FAMILIES = 10;
const MAX_ATTEMPTS = 5;

// `type` (not interface) so the list is assignable to a Prisma Json value.
// `prevJti` + `rotatedAt` (ms) = the token this one replaced: a second tab that
// still holds it within PREV_JTI_GRACE_MS gets an access token, no rotation.
export type RefreshFamily = {
  fam: string;
  jti: string;
  exp: number;
  prevJti?: string;
  rotatedAt?: number;
};

export const PREV_JTI_GRACE_MS = 30_000;

export const newFamilyId = () => crypto.randomBytes(16).toString('hex');

export const readFamilies = (raw: unknown): RefreshFamily[] =>
  Array.isArray(raw)
    ? raw.filter(
        (f): f is RefreshFamily =>
          !!f &&
          typeof f.fam === 'string' &&
          typeof f.jti === 'string' &&
          typeof f.exp === 'number',
      )
    : [];

// Drops expired entries and keeps the newest MAX (the list is oldest first).
export const pruneFamilies = (list: RefreshFamily[], nowMs = Date.now()) =>
  list.filter((f) => f.exp * 1000 > nowMs).slice(-MAX_REFRESH_FAMILIES);

// Puts a family at the end (most recently used) with its current jti.
export const upsertFamily = (list: RefreshFamily[], entry: RefreshFamily) =>
  pruneFamilies([...list.filter((f) => f.fam !== entry.fam), entry]);

const loadUser = (userId: string) =>
  prisma.user.findUnique({
    where: { id: userId },
    include: { verification: { select: { status: true } } },
    // SEC-FIX-12: the field is omitted globally (shared/prisma.ts).
    omit: { refreshFamilies: false },
  });

const isFullRow = (row: unknown, userId: string): row is LoadedUser => {
  const r = row as Partial<LoadedUser> | null | undefined;
  return (
    !!r &&
    r.id === userId &&
    r.updatedAt instanceof Date &&
    r.refreshFamilies !== undefined
  );
};

export type FamilyOutcome<T> = {
  /** New list to store, or null to leave the row unchanged. */
  next: RefreshFamily[] | null;
  result?: T;
  /** Thrown only after `next` was stored (e.g. reuse: delete, then 401). */
  error?: AppError;
};

type LoadedUser = NonNullable<Awaited<ReturnType<typeof loadUser>>>;

/**
 * Read-modify-write of the user's families under the `updatedAt` lock.
 * `compute` may throw to refuse without writing; it is re-run on a conflict.
 * `seed` is a full user row the caller read a moment ago (saves one read on
 * the first attempt; a stale seed only costs a conflict and a re-read).
 */
export const withFamilies = async <T>(
  userId: string,
  compute: (
    user: LoadedUser,
    families: RefreshFamily[],
  ) => Promise<FamilyOutcome<T>> | FamilyOutcome<T>,
  seed?: unknown,
): Promise<T> => {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const user =
      attempt === 0 && isFullRow(seed, userId)
        ? seed
        : await loadUser(userId);
    if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    const outcome = await compute(user, readFamilies(user.refreshFamilies));

    if (outcome.next) {
      const { count } = await prisma.user.updateMany({
        where: { id: userId, updatedAt: user.updatedAt },
        data: { refreshFamilies: outcome.next },
      });
      if (count !== 1) continue; // the row changed since the read: redo
    }
    if (outcome.error) throw outcome.error;
    return outcome.result as T;
  }
  throw new AppError(
    httpStatus.CONFLICT,
    'Session update conflict. Please try again.',
  );
};

/** Removes one family (logout / reuse). Silent when it is already gone. */
export const removeFamily = (userId: string, fam: string) =>
  withFamilies<void>(userId, (_user, families) =>
    families.some((f) => f.fam === fam)
      ? { next: families.filter((f) => f.fam !== fam) }
      : { next: null },
  );
