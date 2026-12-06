// Prisma on MongoDB: `{ field: null }` matches only a stored null. A field
// that was never written (optional, no default, omitted on create) is
// "missing" and needs `{ field: { isSet: false } }`. Every "is empty" guard
// in a where clause must accept both, or it never matches a fresh document.

type UnsetFilter<K extends string> = [
  { [P in K]: null },
  { [P in K]: { isSet: false } },
];

/**
 * Where fragment: the optional field is null or missing.
 * Use as `AND: [unset('riderId'), unset('lockUntil')]`.
 */
export const unset = <K extends string>(field: K) =>
  ({
    OR: [{ [field]: null }, { [field]: { isSet: false } }] as unknown as UnsetFilter<K>,
  });

/**
 * Where fragment: the optional field is null, missing, or matches one of the
 * extra filters. Example: a lock that is free or stale,
 * `unsetOr('lockUntil', { lockUntil: { lt: now } })`.
 */
export const unsetOr = <K extends string, E extends object>(field: K, ...extra: E[]) => ({
  OR: [...unset(field).OR, ...extra] as Array<UnsetFilter<K>[number] | E>,
});
