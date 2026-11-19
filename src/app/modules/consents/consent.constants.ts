// P2-SUP-13 (CD-90, X53, BB-11/BB-14): consent purposes, channels and rules.
// Add a purpose here (with its rule) to extend the list.

export const CONSENT_PURPOSES = ['support_contact', 'service_notifications', 'marketing'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const CONSENT_CHANNELS = ['in_app', 'email', 'sms', 'whatsapp', 'phone'] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];

export const CONSENT_STATUSES = ['granted', 'withdrawn'] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];

/** app = the customer in the app; agent_call / email = recorded by an agent. */
export const CONSENT_SOURCES = ['app', 'agent_call', 'email'] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];
export const AGENT_SOURCES = ['agent_call', 'email'] as const;

export type PurposeRule = {
  /** State when the customer never recorded a choice. */
  defaultGranted: boolean;
  /** A reply on a case the customer opened, on the channel they used, is allowed. */
  caseReplyAllowed: boolean;
  /** A transactional message about the customer's active job is allowed. */
  activeJobAllowed: boolean;
};

// PROVISIONAL defaults (docs silent): support contact and service
// notifications are on until withdrawn; marketing is opt-in (off until granted).
export const PURPOSE_RULES: Record<ConsentPurpose, PurposeRule> = {
  support_contact: { defaultGranted: true, caseReplyAllowed: true, activeJobAllowed: false },
  service_notifications: { defaultGranted: true, caseReplyAllowed: false, activeJobAllowed: true },
  marketing: { defaultGranted: false, caseReplyAllowed: false, activeJobAllowed: false },
};

export const DEFAULT_PREFERRED_CHANNELS: ConsentChannel[] = ['in_app'];

export const CONSENT_WITHDRAWN = 'CONSENT_WITHDRAWN';

/** History rows read to derive the current state (bounded). */
export const STATE_READ_LIMIT = 1000;
