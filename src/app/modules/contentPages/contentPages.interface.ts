export interface IUpdatePagePayload {
  content: string;
}

export interface IPageContentResponse {
  key: 'aboutUs' | 'termsAndCondition' | 'privacyPolicy';
  content: string | null;
  /** E2E-23: true until the client's final text is saved (see isDraftContent). */
  draft: boolean;
  /** Shown above a draft page; null once the final text is in. */
  draftNotice: string | null;
}
