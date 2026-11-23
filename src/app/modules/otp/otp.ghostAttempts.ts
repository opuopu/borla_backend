// K32 / CD-98: a reset token issued for an unknown email names a random
// userId with no Verification row. Wrong-code attempts for such tokens are
// counted here so they hit the same 5-wrong-codes lockout as a real account.
// The map is in memory and per pod (like the other request limits), bounded
// in size; an entry lives as long as the token that created it.

export const GHOST_ATTEMPTS_CAP = 10_000;

type Entry = { attempts: number; expiresAt: number };

const entries = new Map<string, Entry>();

const pruneExpired = (now: number) => {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
};

/**
 * Counts one attempt for the token's userId, unless the limit is already
 * reached. Returns false when the attempt is refused (locked out), mirroring
 * the atomic reserve on a real Verification row.
 */
export const reserveGhostAttempt = (
  userId: string,
  expiresAtMs: number,
  maxAttempts: number,
  now = Date.now(),
): boolean => {
  const current = entries.get(userId);
  if (current && current.expiresAt > now) {
    if (current.attempts >= maxAttempts) return false;
    current.attempts += 1;
    return true;
  }
  if (current) entries.delete(userId);
  if (entries.size >= GHOST_ATTEMPTS_CAP) {
    pruneExpired(now);
    // Still full: drop the oldest entries (Map keeps insertion order).
    while (entries.size >= GHOST_ATTEMPTS_CAP) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }
  entries.set(userId, { attempts: 1, expiresAt: expiresAtMs });
  return true;
};

export const ghostAttemptsSize = () => entries.size;
export const resetGhostAttempts = () => entries.clear();
