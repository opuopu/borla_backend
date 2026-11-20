// P2-SUP-12 (CD-90): basic knowledge base (support-and-risk.md, Section 7).
// The article row is the live copy. Each publish bumps `version` and writes an
// immutable KnowledgeArticleVersion snapshot; snapshots are never edited.
// P2-SUP-12b (owner decision 2026-11-19): editing a published or archived
// article writes a separate `draft`; the live fields (what customers, riders and
// agent snippets use) stay unchanged until the draft is published.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import {
  KB_EXCERPT_CHARS,
  KB_PERMISSION,
  KB_RELATED_LIMIT,
  KbAudience,
  KbStatus,
} from './knowledgeBase.constants';

type Actor = { userId: string; role: string; ip?: string | null };
type Fields = {
  title: string;
  body: string;
  category: string;
  audience: string;
  tags: string[];
  language: string;
};
type Query = {
  q?: string;
  category?: string;
  language?: string;
  audience?: string;
  status?: string;
  page?: number;
  limit?: number;
};
type Row = {
  id: string;
  title: string;
  body: string;
  category: string;
  tags: string[];
  audience: string;
  language: string;
  version: number;
  updatedAt: Date;
  status?: string;
  draft?: unknown;
};

const rec = (actor: Actor, access: Access, action: string, id: string, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'knowledge_article',
    entityId: id,
    before: null,
    after,
    ip: actor.ip,
  });

export const excerptOf = (body: string, max = KB_EXCERPT_CHARS) => {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}...`;
};

/** Case-insensitive text search over title, body and tags (tags are stored lower case). */
export const searchClause = (q?: string) => {
  const term = q?.trim();
  if (!term) return {};
  return {
    OR: [
      { title: { contains: term, mode: 'insensitive' as const } },
      { body: { contains: term, mode: 'insensitive' as const } },
      { tags: { has: term.toLowerCase() } },
    ],
  };
};

const paged = async (where: Record<string, unknown>, q: Query) => {
  const page = q.page ?? 1;
  const take = Math.min(q.limit ?? 20, 100);
  const [total, rows] = await Promise.all([
    prisma.knowledgeArticle.count({ where: where as never }),
    prisma.knowledgeArticle.findMany({
      where: where as never,
      orderBy: [{ updatedAt: 'desc' }],
      skip: (page - 1) * take,
      take,
    }),
  ]);
  return { rows, meta: { page, limit: take, total, totalPage: Math.max(Math.ceil(total / take), 1) } };
};

const summary = (a: Row, withStatus: boolean) => ({
  id: a.id,
  title: a.title,
  excerpt: excerptOf(a.body),
  category: a.category,
  tags: a.tags,
  audience: a.audience,
  language: a.language,
  version: a.version,
  updatedAt: a.updatedAt,
  ...(withStatus ? { status: a.status, hasDraft: a.draft != null } : {}),
});

const isManager = (access: Access) => access.permissions.has(KB_PERMISSION.manage);

// ---- staff ------------------------------------------------------------------

/** Agents see published and draft articles (read only); CXS also see archived. */
const staffList = async (q: Query, access: Access) => {
  const visible: KbStatus[] = isManager(access) ? ['draft', 'published', 'archived'] : ['draft', 'published'];
  const status = q.status ? (visible.includes(q.status as KbStatus) ? [q.status] : []) : visible;
  const where = {
    status: { in: status },
    ...(q.category ? { category: q.category } : {}),
    ...(q.audience ? { audience: q.audience } : {}),
    ...(q.language ? { language: q.language } : {}),
    ...searchClause(q.q),
  };
  const { rows, meta } = await paged(where, q);
  return { data: rows.map(a => summary(a, true)), meta };
};

const loadArticle = async (id: string) => {
  const a = await prisma.knowledgeArticle.findUnique({ where: { id } });
  if (!a) throw new AppError(httpStatus.NOT_FOUND, 'Article not found');
  return a;
};

const staffGet = async (id: string, access: Access) => {
  const a = await loadArticle(id);
  if (a.status === 'archived' && !isManager(access)) {
    throw new AppError(httpStatus.NOT_FOUND, 'Article not found');
  }
  return { ...a, hasDraft: a.draft != null };
};

const changed = () =>
  new AppError(httpStatus.CONFLICT, 'Article changed, reload and retry', '', 'ARTICLE_CHANGED');

const create = async (input: Fields, actor: Actor, access: Access) => {
  const a = await prisma.knowledgeArticle.create({
    data: { ...input, status: 'draft', version: 0, createdById: actor.userId, updatedById: actor.userId },
  });
  await rec(actor, access, 'support.kb_created', a.id, { title: a.title, audience: a.audience, category: a.category });
  return a;
};

/**
 * A never-published draft is edited in place. A published or archived article
 * keeps its live text: the edit goes into `draft` (merged over any earlier
 * draft), and customers keep seeing the published version until it is published.
 */
const update = async (id: string, input: Partial<Fields>, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  if (found.status === 'draft') {
    const moved = await prisma.knowledgeArticle.updateMany({
      where: { id, status: 'draft', version: found.version },
      data: { ...input, updatedById: actor.userId },
    });
    if (moved.count !== 1) throw changed();
    await rec(actor, access, 'support.kb_updated', id, { fields: Object.keys(input), status: 'draft' });
    return staffGet(id, access);
  }
  const base = found.draft ?? found;
  const draft = {
    title: input.title ?? base.title,
    body: input.body ?? base.body,
    category: input.category ?? base.category,
    tags: input.tags ?? base.tags,
    audience: input.audience ?? base.audience,
    language: input.language ?? base.language,
    updatedById: actor.userId,
    updatedAt: new Date(),
  };
  // Guarded on status, version and updatedAt so an edit cannot land on a draft a
  // concurrent publish or discard just cleared.
  const moved = await prisma.knowledgeArticle.updateMany({
    where: { id, status: found.status, version: found.version, updatedAt: found.updatedAt },
    data: { draft: { set: draft } },
  });
  if (moved.count !== 1) throw changed();
  await rec(actor, access, 'support.kb_draft_saved', id, { fields: Object.keys(input), status: found.status });
  return staffGet(id, access);
};

/** Throws away the pending draft of a published or archived article. */
const discardDraft = async (id: string, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  if (found.draft == null) {
    throw new AppError(httpStatus.CONFLICT, 'Article has no pending draft', '', 'NO_DRAFT');
  }
  const moved = await prisma.knowledgeArticle.updateMany({
    where: { id, version: found.version, updatedAt: found.updatedAt },
    data: { draft: { set: null }, updatedById: actor.userId },
  });
  if (moved.count !== 1) throw changed();
  await rec(actor, access, 'support.kb_draft_discarded', id, { version: found.version });
  return staffGet(id, access);
};

/**
 * Draft or archived -> published, or a published article with a pending draft:
 * the draft (if any) becomes the live text, the version goes up by one and a
 * snapshot is stored.
 */
const publish = async (id: string, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  const d = found.draft;
  if (found.status === 'published' && d == null) {
    throw new AppError(httpStatus.CONFLICT, 'Article is already published', '', 'ALREADY_PUBLISHED');
  }
  const live = d
    ? { title: d.title, body: d.body, category: d.category, tags: d.tags, audience: d.audience, language: d.language }
    : {};
  // Conditional update: two concurrent publishes cannot both take the same
  // version, and a draft edited after it was read is not published unseen.
  const moved = await prisma.knowledgeArticle.updateMany({
    where: { id, status: found.status, version: found.version, ...(d ? { updatedAt: found.updatedAt } : {}) },
    data: {
      ...live,
      ...(d ? { draft: { set: null } } : {}),
      status: 'published',
      version: found.version + 1,
      publishedById: actor.userId,
      publishedAt: new Date(),
      updatedById: actor.userId,
      archivedAt: null,
    },
  });
  if (moved.count !== 1) throw changed();
  const a = await loadArticle(id);
  await prisma.knowledgeArticleVersion.create({
    data: {
      articleId: id,
      version: a.version,
      title: a.title,
      body: a.body,
      category: a.category,
      tags: a.tags,
      audience: a.audience,
      language: a.language,
      publishedById: actor.userId,
    },
  });
  await rec(actor, access, 'support.kb_published', id, { version: a.version, fromDraft: d != null });
  return a;
};

const archive = async (id: string, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  if (found.status === 'archived') {
    throw new AppError(httpStatus.CONFLICT, 'Article is already archived', '', 'ALREADY_ARCHIVED');
  }
  const moved = await prisma.knowledgeArticle.updateMany({
    where: { id, status: found.status },
    data: { status: 'archived', archivedAt: new Date(), updatedById: actor.userId },
  });
  if (moved.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Article changed, reload and retry', '', 'ARTICLE_CHANGED');
  }
  await rec(actor, access, 'support.kb_archived', id, { from: found.status });
  return loadArticle(id);
};

const versions = async (id: string, access: Access) => {
  await staffGet(id, access);
  return prisma.knowledgeArticleVersion.findMany({
    where: { articleId: id },
    orderBy: { version: 'desc' },
    select: { version: true, title: true, publishedById: true, createdAt: true },
  });
};

const versionOf = async (id: string, version: number, access: Access) => {
  await staffGet(id, access);
  const v = await prisma.knowledgeArticleVersion.findUnique({
    where: { articleId_version: { articleId: id, version } },
  });
  if (!v) throw new AppError(httpStatus.NOT_FOUND, 'Version not found');
  return v;
};

/** Content an agent can paste into a reply. Only published articles; nothing is sent. */
const snippet = async (id: string, access: Access) => {
  const a = await staffGet(id, access);
  if (a.status !== 'published') {
    throw new AppError(httpStatus.CONFLICT, 'Only a published article can be inserted', '', 'NOT_PUBLISHED');
  }
  const link = a.audience === 'staff' ? null : `/knowledge-base/help/${a.id}`;
  const excerpt = excerptOf(a.body);
  return {
    articleId: a.id,
    version: a.version,
    title: a.title,
    excerpt,
    body: a.body,
    link,
    text: link ? `${a.title}\n${excerpt}\n${link}` : `${a.title}\n${excerpt}`,
  };
};

/** Basic suggestion for a case: published articles of the case category (no AI). */
const related = async (caseId: string, access: Access) => {
  if (!access.permissions.has('support.cases:view')) {
    throw new AppError(httpStatus.FORBIDDEN, 'You do not have permission for this');
  }
  const c = await prisma.supportCase.findUnique({
    where: { id: caseId },
    select: { category: true, zoneId: true, requesterRole: true },
  });
  if (!c) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (c.zoneId) accessHelpers.assertZoneAccess(access, c.zoneId);
  const audience: KbAudience = c.requesterRole === 'rider' ? 'rider' : 'customer';
  const rows = await prisma.knowledgeArticle.findMany({
    where: { status: 'published', category: c.category, audience: { in: ['staff', audience] } },
    orderBy: { updatedAt: 'desc' },
    take: KB_RELATED_LIMIT,
  });
  return { caseId, category: c.category, articles: rows.map(a => summary(a, false)) };
};

// ---- customer and rider -------------------------------------------------------

const audienceOfRole = (role: string): KbAudience => (role === 'rider' ? 'rider' : 'customer');

/** Published articles of the caller's audience only. */
const helpList = async (q: Query, role: string) => {
  const where = {
    status: 'published',
    audience: audienceOfRole(role),
    ...(q.category ? { category: q.category } : {}),
    ...(q.language ? { language: q.language } : {}),
    ...searchClause(q.q),
  };
  const { rows, meta } = await paged(where, q);
  return { data: rows.map(a => summary(a, false)), meta };
};

const helpGet = async (id: string, role: string) => {
  const a = await prisma.knowledgeArticle.findFirst({
    where: { id, status: 'published', audience: audienceOfRole(role) },
  });
  if (!a) throw new AppError(httpStatus.NOT_FOUND, 'Article not found');
  return {
    id: a.id,
    title: a.title,
    body: a.body,
    category: a.category,
    tags: a.tags,
    language: a.language,
    version: a.version,
    updatedAt: a.updatedAt,
  };
};

export const knowledgeBaseServices = {
  staffList,
  staffGet,
  create,
  update,
  discardDraft,
  publish,
  archive,
  versions,
  versionOf,
  snippet,
  related,
  helpList,
  helpGet,
};
