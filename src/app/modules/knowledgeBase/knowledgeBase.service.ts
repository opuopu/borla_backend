// P2-SUP-12 (CD-90): basic knowledge base (support-and-risk.md, Section 7).
// The article row is the live copy. Each publish bumps `version` and writes an
// immutable KnowledgeArticleVersion snapshot; snapshots are never edited.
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
  ...(withStatus ? { status: a.status } : {}),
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
  return a;
};

const create = async (input: Fields, actor: Actor, access: Access) => {
  const a = await prisma.knowledgeArticle.create({
    data: { ...input, status: 'draft', version: 0, createdById: actor.userId, updatedById: actor.userId },
  });
  await rec(actor, access, 'support.kb_created', a.id, { title: a.title, audience: a.audience, category: a.category });
  return a;
};

/**
 * Edits the live copy. A published article that is edited goes back to draft
 * (the customer app must never show unreviewed text); publish it again to
 * release a new version. Archived articles stay archived.
 */
const update = async (id: string, input: Partial<Fields>, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  const a = await prisma.knowledgeArticle.update({
    where: { id },
    data: {
      ...input,
      updatedById: actor.userId,
      ...(found.status === 'published' ? { status: 'draft' } : {}),
    },
  });
  await rec(actor, access, 'support.kb_updated', id, { fields: Object.keys(input), status: a.status });
  return a;
};

/** Draft or archived -> published; the version number goes up by one and a snapshot is stored. */
const publish = async (id: string, actor: Actor, access: Access) => {
  const found = await loadArticle(id);
  if (found.status === 'published') {
    throw new AppError(httpStatus.CONFLICT, 'Article is already published', '', 'ALREADY_PUBLISHED');
  }
  // Conditional update: two concurrent publishes cannot both take the same version.
  const moved = await prisma.knowledgeArticle.updateMany({
    where: { id, status: found.status, version: found.version },
    data: {
      status: 'published',
      version: found.version + 1,
      publishedById: actor.userId,
      publishedAt: new Date(),
      updatedById: actor.userId,
      archivedAt: null,
    },
  });
  if (moved.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Article changed, reload and retry', '', 'ARTICLE_CHANGED');
  }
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
  await rec(actor, access, 'support.kb_published', id, { version: a.version });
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
  publish,
  archive,
  versions,
  versionOf,
  snippet,
  related,
  helpList,
  helpGet,
};
