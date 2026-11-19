// P2-SUP-12 (CD-90): basic knowledge base. Provisional values are marked.
import { CASE_CATEGORIES } from '../supportCases/supportCase.constants';

export const KB_CATEGORIES = CASE_CATEGORIES; // same categories as support cases
export const KB_AUDIENCES = ['staff', 'customer', 'rider'] as const;
export type KbAudience = (typeof KB_AUDIENCES)[number];
export const KB_STATUSES = ['draft', 'published', 'archived'] as const;
export type KbStatus = (typeof KB_STATUSES)[number];

export const KB_DEFAULT_LANGUAGE = 'en';
export const KB_EXCERPT_CHARS = 280;
export const KB_RELATED_LIMIT = 5;
export const KB_MAX_TAGS = 10;

export const KB_PERMISSION = { view: 'support.kb:view', manage: 'support.kb:do' } as const;
