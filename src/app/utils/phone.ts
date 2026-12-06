// E2E-13: one stored form for phone numbers, so `0240000201`, `233240000201`
// and `+233240000201` are the same account identifier.
//
// Canonical form: E.164. A Ghana number (national part of 9 digits, written
// with `+233`, `233`, `00233`, a leading `0`, or bare) becomes `+233XXXXXXXXX`.
// Any other number keeps its digits (with `+` when it was written with `+` or
// `00`). Existing rows are not rewritten: look-ups use `phoneLookupValues`,
// which also matches the older spellings of the same Ghana number.

const GHANA_CODE = '233';
const NATIONAL_LENGTH = 9;

const digitsOf = (value: string) => value.replace(/\D/g, '');

/** National part (9 digits) of a Ghana number, or null when it is not one. */
export const ghanaNationalPart = (phone: string | null | undefined): string | null => {
  const raw = String(phone ?? '').trim();
  let digits = digitsOf(raw);
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith(GHANA_CODE) && digits.length === GHANA_CODE.length + NATIONAL_LENGTH) {
    return digits.slice(GHANA_CODE.length);
  }
  if (raw.startsWith('+')) return null;
  if (digits.startsWith('0') && digits.length === NATIONAL_LENGTH + 1) return digits.slice(1);
  if (digits.length === NATIONAL_LENGTH && !digits.startsWith('0')) return digits;
  return null;
};

/** Canonical stored form of a phone number ('' for an empty value). */
export const canonicalPhone = (phone: string | null | undefined): string => {
  const raw = String(phone ?? '').trim();
  if (!raw) return '';
  const national = ghanaNationalPart(raw);
  if (national) return `+${GHANA_CODE}${national}`;
  const digits = digitsOf(raw);
  if (!digits) return raw;
  if (raw.startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00') && digits.length > 2) return `+${digits.slice(2)}`;
  return digits;
};

/**
 * Every stored spelling that is the same number as `phone`: the canonical
 * form first, then the legacy spellings of a Ghana number and the value as
 * typed. Use with `{ phoneNumber: { in: phoneLookupValues(x) } }`.
 */
export const phoneLookupValues = (phone: string | null | undefined): string[] => {
  const raw = String(phone ?? '').trim();
  if (!raw) return [];
  const national = ghanaNationalPart(raw);
  const values = national
    ? [`+${GHANA_CODE}${national}`, `${GHANA_CODE}${national}`, `0${national}`, national, raw]
    : [canonicalPhone(raw), raw];
  return [...new Set(values.filter(Boolean))];
};

/** True when two phone values are the same number. */
export const samePhone = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const left = canonicalPhone(a);
  return !!left && left === canonicalPhone(b);
};
