import { maskedPhone } from '../person360/person360.masking';

// P2-SUP-8 (CD-85): phone numbers on cases are masked for every staff role.
// A staff member reveals one number with POST /support-cases/:id/reveal-phone.

type CaseRow = {
  requesterPhone?: string | null;
  subject?: string;
  bookingId?: string | null;
  bookingIds?: string[] | null;
};

/** Jobs linked to a case: the original single link plus the added ones (no data rewrite). */
export const linkedJobIdsOf = (c: { bookingId?: string | null; bookingIds?: string[] | null }) =>
  [...new Set([c.bookingId, ...(c.bookingIds ?? [])].filter((x): x is string => !!x))];

/** A case row for staff: requester phone masked (also inside a phone case's subject). */
export const maskCase = <T extends CaseRow>(c: T) => {
  const raw = c.requesterPhone ?? null;
  const masked = maskedPhone(raw);
  return {
    ...c,
    requesterPhone: masked,
    phoneMasked: true,
    ...(typeof c.subject === 'string' && raw ? { subject: c.subject.split(raw).join(masked ?? '') } : {}),
    linkedJobIds: linkedJobIdsOf(c),
  };
};

/** Case events for staff: a logged call keeps its number masked. */
export const maskEvent = <T extends { data?: unknown }>(e: T) => {
  const d = e.data as Record<string, unknown> | null | undefined;
  if (!d || typeof d !== 'object' || typeof d.phone !== 'string') return e;
  return { ...e, data: { ...d, phone: maskedPhone(d.phone) } };
};
