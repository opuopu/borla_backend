import { Access, hasAnyPermission } from '../access/access.service';
import { maskEmail, maskPhone } from '../../utils/safeLog';

// P2-CX-1 (support-and-risk.md, Access): who sees what in a 360 view.

/** Any staff with one of these may open a 360 view. */
export const VIEW_KEYS = [
  'jobs.view:view',
  'support.cases:view',
  'riders.view:view',
  'risk.alerts:view',
];

/**
 * Email in full only for these; everyone else sees it masked. Phone numbers are
 * masked for every staff role (P2-SUP-8, CD-85); these staff may reveal one
 * number at a time with a reason (person360.reveal.ts, audit-logged).
 */
const CONTACT_KEYS = ['support.cases:do', 'riders.view:view', 'risk.alerts:view'];
export const REVEAL_KEYS = CONTACT_KEYS;

export const canSeeContact = (access: Access) => hasAnyPermission(access, CONTACT_KEYS);
export const canRevealPhone = (access: Access) => hasAnyPermission(access, REVEAL_KEYS);
/** Money figures (balances, prices, refunds) need the ledger view. */
export const canSeeMoney = (access: Access) =>
  hasAnyPermission(access, ['ledger.view:view']);

/** A phone number as staff see it by default (always masked). */
export const maskedPhone = (phone: string | null | undefined) =>
  (maskPhone(phone) as string | null | undefined) ?? null;

export const contactOf = (
  access: Access,
  user: { email?: string | null; phoneNumber?: string | null },
) => {
  const fullEmail = canSeeContact(access);
  return {
    email: fullEmail ? (user.email ?? null) : ((maskEmail(user.email) as string | null) ?? null),
    phone: maskedPhone(user.phoneNumber),
    contactMasked: true,
    phoneMasked: true,
    emailMasked: !fullEmail,
  };
};

/** The amount when the viewer may see money, else null. */
export const moneyOf = (access: Access, pesewas: number | null | undefined) =>
  canSeeMoney(access) ? (pesewas ?? 0) : null;
