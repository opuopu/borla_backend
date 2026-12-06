import prisma from 'app/shared/prisma';
import { IPageContentResponse } from './contentPages.interface';

// E2E-23 (provisional): the client has not supplied the Terms, Privacy and
// About texts yet (blockers.md B12). Until an admin saves a real text through
// PATCH /content-pages/*, the page is marked as a draft. A real legal text is
// never this short, so "empty or under 200 characters" means placeholder.
export const DRAFT_MAX_LENGTH = 200;
export const DRAFT_NOTICE =
  'Draft. The final text has not been published yet.';

export const isDraftContent = (content: string | null | undefined) =>
  String(content ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .trim().length < DRAFT_MAX_LENGTH;

const pageOf = (
  key: IPageContentResponse['key'],
  content: string | null,
): IPageContentResponse => {
  const draft = isDraftContent(content);
  return { key, content, draft, draftNotice: draft ? DRAFT_NOTICE : null };
};

const getOrCreateContents = async () => {
  const contents = await (prisma.contents as any).findFirst();
  if (contents) return contents;

  return (prisma.contents as any).create({
    data: {
      aboutUs: '',
      termsAndCondition: '',
      privacyPolicy: '',
    },
  });
};

const getPageContent = async (
  key: 'aboutUs' | 'termsAndCondition' | 'privacyPolicy',
): Promise<IPageContentResponse> => {
  const contents = await getOrCreateContents();
  const normalizedContents = contents as Record<string, string | null>;

  return pageOf(key, normalizedContents[key] ?? null);
};

const updatePageContent = async (
  key: 'aboutUs' | 'termsAndCondition' | 'privacyPolicy',
  content: string,
): Promise<IPageContentResponse> => {
  const contents = await getOrCreateContents();

  const updated = await (prisma.contents as any).update({
    where: { id: contents.id },
    data: { [key]: content },
  });

  const normalizedUpdated = updated as Record<string, string | null>;

  return pageOf(key, normalizedUpdated[key] ?? null);
};

export const contentPagesService = {
  getPageContent,
  updatePageContent,
};
