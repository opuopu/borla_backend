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

/** Phone and email in full only for these; everyone else sees them masked. */
const CONTACT_KEYS = ['support.cases:do', 'riders.view:view', 'risk.alerts:view'];

export const canSeeContact = (access: Access) => hasAnyPermission(access, CONTACT_KEYS);
/** Money figures (balances, prices, refunds) need the ledger view. */
export const canSeeMoney = (access: Access) =>
  hasAnyPermission(access, ['ledger.view:view']);

export const contactOf = (
  access: Access,
  user: { email?: string | null; phoneNumber?: string | null },
) => {
  const full = canSeeContact(access);
  return {
    email: full ? (user.email ?? null) : ((maskEmail(user.email) as string | null) ?? null),
    phone: full
      ? (user.phoneNumber ?? null)
      : ((maskPhone(user.phoneNumber) as string | null) ?? null),
    contactMasked: !full,
  };
};

/** The amount when the viewer may see money, else null. */
export const moneyOf = (access: Access, pesewas: number | null | undefined) =>
  canSeeMoney(access) ? (pesewas ?? 0) : null;
