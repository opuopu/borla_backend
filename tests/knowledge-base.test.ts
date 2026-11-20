// P2-SUP-12 (CD-90): knowledge base. Permissions, audience filter, versioning, search.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    knowledgeArticle: {
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    knowledgeArticleVersion: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
    supportCase: { findUnique: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import { PROFILE_PERMISSIONS, ProfileCode } from '@app/modules/access/access.constants';
import { accessServices } from '@app/modules/access/access.service';
import { knowledgeBaseServices as kb } from '@app/modules/knowledgeBase/knowledgeBase.service';
import app from '../src/app';

const db = prisma as any;
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const ART_ID = '64b7f0c2a1b2c3d4e5f60999';
const CASE_ID = '64b7f0c2a1b2c3d4e5f60888';

const accessOf = (profile: ProfileCode) => ({
  userId: USER_ID,
  role: 'sub_admin',
  profiles: [profile],
  permissions: PROFILE_PERMISSIONS[profile],
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const actor = { userId: USER_ID, role: 'sub_admin', ip: null };

const staffToken = (profile: ProfileCode) => {
  db.user.findFirst.mockResolvedValue({ id: USER_ID, role: 'sub_admin', status: 'active', isDeleted: false, verification: { status: true } });
  jest.spyOn(accessServices, 'resolveAccess').mockResolvedValue(accessOf(profile) as never);
  return `Bearer ${jwt.sign({ userId: USER_ID, role: 'sub_admin' }, process.env.JWT_ACCESS_SECRET!)}`;
};
const userToken = (role: 'user' | 'rider') => {
  db.user.findFirst.mockResolvedValue({ id: USER_ID, role, status: 'active', isDeleted: false, verification: { status: true } });
  return `Bearer ${jwt.sign({ userId: USER_ID, role }, process.env.JWT_ACCESS_SECRET!)}`;
};

const article = (over: Record<string, unknown> = {}) => ({
  id: ART_ID,
  title: 'Refund times',
  body: 'Refunds reach MoMo within 3 days.',
  category: 'payment',
  tags: ['refund'],
  audience: 'customer',
  language: 'en',
  status: 'draft',
  version: 0,
  updatedAt: new Date('2026-11-19T10:00:00Z'),
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.knowledgeArticle.count.mockResolvedValue(0);
  db.knowledgeArticle.findMany.mockResolvedValue([]);
});

describe('permissions', () => {
  it('table: CXS manages, agents/OPM/audit read only, others none', () => {
    expect(PROFILE_PERMISSIONS.CXS.has('support.kb:do')).toBe(true);
    expect(PROFILE_PERMISSIONS.CXS.has('support.kb:view')).toBe(true);
    for (const p of ['CSA', 'OPM', 'AUD'] as ProfileCode[]) {
      expect(PROFILE_PERMISSIONS[p].has('support.kb:view')).toBe(true);
      expect(PROFILE_PERMISSIONS[p].has('support.kb:do')).toBe(false);
    }
    expect(PROFILE_PERMISSIONS.FAN.has('support.kb:view')).toBe(false);
  });

  it('an agent cannot create, publish or archive (403); CXS can create (201)', async () => {
    const body = { title: 'Refund times', body: 'text', category: 'payment', audience: 'customer' };
    const agent = staffToken('CSA');
    await request(app).post('/api/v1/knowledge-base/articles').set('Authorization', agent).send(body).expect(403);
    await request(app).post(`/api/v1/knowledge-base/articles/${ART_ID}/publish`).set('Authorization', agent).expect(403);
    await request(app).post(`/api/v1/knowledge-base/articles/${ART_ID}/archive`).set('Authorization', agent).expect(403);
    expect(db.knowledgeArticle.create).not.toHaveBeenCalled();

    const cxs = staffToken('CXS');
    db.knowledgeArticle.create.mockResolvedValue(article());
    const res = await request(app).post('/api/v1/knowledge-base/articles').set('Authorization', cxs).send(body).expect(201);
    expect(res.body.data.status).toBe('draft');
    expect(db.knowledgeArticle.create.mock.calls[0][0].data).toMatchObject({ status: 'draft', version: 0, language: 'en', tags: [] });
  });

  it('staff without the permission (FAN) cannot read (403); a customer cannot use staff routes (401, role check)', async () => {
    await request(app).get('/api/v1/knowledge-base/articles').set('Authorization', staffToken('FAN')).expect(403);
    await request(app).get('/api/v1/knowledge-base/articles').set('Authorization', userToken('user')).expect(401);
  });

  it('agents list drafts and published but never archived', async () => {
    await request(app).get('/api/v1/knowledge-base/articles?status=archived').set('Authorization', staffToken('CSA')).expect(200);
    expect(db.knowledgeArticle.findMany.mock.calls[0][0].where.status).toEqual({ in: [] });
    await request(app).get('/api/v1/knowledge-base/articles').set('Authorization', staffToken('CSA')).expect(200);
    expect(db.knowledgeArticle.findMany.mock.calls[1][0].where.status).toEqual({ in: ['draft', 'published'] });
    await request(app).get('/api/v1/knowledge-base/articles').set('Authorization', staffToken('CXS')).expect(200);
    expect(db.knowledgeArticle.findMany.mock.calls[2][0].where.status).toEqual({ in: ['draft', 'published', 'archived'] });
  });
});

describe('audience filter (customer and rider)', () => {
  it('a customer sees only published customer articles', async () => {
    await request(app).get('/api/v1/knowledge-base/help').set('Authorization', userToken('user')).expect(200);
    expect(db.knowledgeArticle.findMany.mock.calls[0][0].where).toMatchObject({ status: 'published', audience: 'customer' });
  });

  it('a rider sees only published rider articles', async () => {
    await request(app).get('/api/v1/knowledge-base/help').set('Authorization', userToken('rider')).expect(200);
    expect(db.knowledgeArticle.findMany.mock.calls[0][0].where).toMatchObject({ status: 'published', audience: 'rider' });
  });

  it('a single article outside the audience or not published is 404', async () => {
    db.knowledgeArticle.findFirst.mockResolvedValue(null);
    await request(app).get(`/api/v1/knowledge-base/help/${ART_ID}`).set('Authorization', userToken('user')).expect(404);
    expect(db.knowledgeArticle.findFirst.mock.calls[0][0].where).toEqual({ id: ART_ID, status: 'published', audience: 'customer' });
  });

  it('the customer view hides staff fields', async () => {
    db.knowledgeArticle.findFirst.mockResolvedValue({ ...article({ status: 'published', version: 1 }), createdById: 'x', updatedById: 'y' });
    const res = await request(app).get(`/api/v1/knowledge-base/help/${ART_ID}`).set('Authorization', userToken('user')).expect(200);
    expect(res.body.data).not.toHaveProperty('createdById');
    expect(res.body.data).not.toHaveProperty('status');
    expect(res.body.data.title).toBe('Refund times');
  });
});

describe('versioning', () => {
  it('publish bumps the version and stores an immutable snapshot', async () => {
    db.knowledgeArticle.findUnique
      .mockResolvedValueOnce(article({ status: 'draft', version: 0 }))
      .mockResolvedValueOnce(article({ status: 'published', version: 1 }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    const a = await kb.publish(ART_ID, actor, accessOf('CXS') as never);
    expect(a.version).toBe(1);
    expect(db.knowledgeArticle.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: ART_ID, status: 'draft', version: 0 },
      data: { status: 'published', version: 1 },
    });
    expect(db.knowledgeArticleVersion.create.mock.calls[0][0].data).toMatchObject({ articleId: ART_ID, version: 1, title: 'Refund times' });
  });

  it('a never-published draft is edited in place', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(article({ status: 'draft', version: 0 }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    await kb.update(ART_ID, { body: 'New text' }, actor, accessOf('CXS') as never);
    expect(db.knowledgeArticle.updateMany.mock.calls[0][0]).toEqual({
      where: { id: ART_ID, status: 'draft', version: 0 },
      data: { body: 'New text', updatedById: USER_ID },
    });
  });

  // P2-SUP-12b: editing a published article keeps the live text.
  it('editing a published article saves a separate draft; the live text and status stay', async () => {
    const live = article({ status: 'published', version: 1 });
    db.knowledgeArticle.findUnique.mockResolvedValue(live);
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    await kb.update(ART_ID, { body: 'New text' }, actor, accessOf('CXS') as never);
    const call = db.knowledgeArticle.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: ART_ID, status: 'published', version: 1, updatedAt: live.updatedAt });
    expect(Object.keys(call.data)).toEqual(['draft']);
    expect(call.data.draft.set).toMatchObject({ title: 'Refund times', body: 'New text', audience: 'customer', updatedById: USER_ID });
  });

  it('a second edit merges over the earlier draft, not the live text', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(
      article({ status: 'published', version: 1, draft: { ...article(), title: 'Draft title', body: 'Draft body' } }),
    );
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    await kb.update(ART_ID, { tags: ['momo'] }, actor, accessOf('CXS') as never);
    expect(db.knowledgeArticle.updateMany.mock.calls[0][0].data.draft.set).toMatchObject({
      title: 'Draft title',
      body: 'Draft body',
      tags: ['momo'],
    });
  });

  it('customers keep seeing the published version while a draft is pending', async () => {
    db.knowledgeArticle.findFirst.mockResolvedValue(
      article({ status: 'published', version: 1, draft: { ...article(), body: 'Unreviewed text' } }),
    );
    const res = await request(app).get(`/api/v1/knowledge-base/help/${ART_ID}`).set('Authorization', userToken('user')).expect(200);
    expect(res.body.data.body).toBe('Refunds reach MoMo within 3 days.');
    expect(res.body.data).not.toHaveProperty('draft');
  });

  it('agent snippets use the published text, not the draft', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(
      article({ status: 'published', version: 1, draft: { ...article(), body: 'Unreviewed text' } }),
    );
    const s = await kb.snippet(ART_ID, accessOf('CSA') as never);
    expect(s.body).toBe('Refunds reach MoMo within 3 days.');
  });

  it('publishing a pending draft applies it, clears it and makes version 2', async () => {
    const pending = article({ status: 'published', version: 1, draft: { ...article(), body: 'New text', updatedById: USER_ID } });
    db.knowledgeArticle.findUnique
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(article({ status: 'published', version: 2, body: 'New text' }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    const again = await kb.publish(ART_ID, actor, accessOf('CXS') as never);
    expect(again.version).toBe(2);
    const call = db.knowledgeArticle.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: ART_ID, status: 'published', version: 1, updatedAt: pending.updatedAt });
    expect(call.data).toMatchObject({ body: 'New text', draft: { set: null }, status: 'published', version: 2 });
    expect(db.knowledgeArticleVersion.create.mock.calls[0][0].data).toMatchObject({ version: 2, body: 'New text' });
  });

  it('a draft edited or published concurrently is a 409 and nothing is snapshotted', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(article({ status: 'published', version: 1, draft: { ...article() } }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 0 });
    await expect(kb.publish(ART_ID, actor, accessOf('CXS') as never)).rejects.toMatchObject({ statusCode: 409 });
    await expect(kb.update(ART_ID, { body: 'x' }, actor, accessOf('CXS') as never)).rejects.toMatchObject({ statusCode: 409 });
    expect(db.knowledgeArticleVersion.create).not.toHaveBeenCalled();
  });

  it('a pending draft can be discarded (CXS only); with no draft it is 409', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(article({ status: 'published', version: 1, draft: { ...article() } }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 1 });
    await kb.discardDraft(ART_ID, actor, accessOf('CXS') as never);
    expect(db.knowledgeArticle.updateMany.mock.calls[0][0].data).toEqual({ draft: { set: null }, updatedById: USER_ID });

    db.knowledgeArticle.findUnique.mockResolvedValue(article({ status: 'published', version: 1, draft: null }));
    await expect(kb.discardDraft(ART_ID, actor, accessOf('CXS') as never)).rejects.toMatchObject({ statusCode: 409 });
    await request(app).delete(`/api/v1/knowledge-base/articles/${ART_ID}/draft`).set('Authorization', staffToken('CSA')).expect(403);
  });

  it('an already published article cannot be published again (409); a lost race is 409', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValueOnce(article({ status: 'published', version: 1 }));
    await expect(kb.publish(ART_ID, actor, accessOf('CXS') as never)).rejects.toMatchObject({ statusCode: 409 });
    db.knowledgeArticle.findUnique.mockResolvedValueOnce(article({ status: 'draft', version: 0 }));
    db.knowledgeArticle.updateMany.mockResolvedValue({ count: 0 });
    await expect(kb.publish(ART_ID, actor, accessOf('CXS') as never)).rejects.toMatchObject({ statusCode: 409 });
    expect(db.knowledgeArticleVersion.create).not.toHaveBeenCalled();
  });

  it('previous versions are retrievable; the snapshot API has no write path', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValue(article({ status: 'published', version: 2 }));
    db.knowledgeArticleVersion.findUnique.mockResolvedValue({ articleId: ART_ID, version: 1, body: 'Old text' });
    const v = await kb.versionOf(ART_ID, 1, accessOf('CSA') as never);
    expect(v.body).toBe('Old text');
    expect(db.knowledgeArticleVersion.findUnique.mock.calls[0][0].where).toEqual({ articleId_version: { articleId: ART_ID, version: 1 } });
    await request(app).patch(`/api/v1/knowledge-base/articles/${ART_ID}/versions/1`).set('Authorization', staffToken('CXS')).send({ body: 'x' }).expect(404);
  });
});

describe('search, snippet and related', () => {
  it('searches title, body and lower-cased tags case-insensitively, with a category filter', async () => {
    await kb.helpList({ q: 'Refund', category: 'payment' }, 'user');
    const where = db.knowledgeArticle.findMany.mock.calls[0][0].where;
    expect(where.category).toBe('payment');
    expect(where.OR).toEqual([
      { title: { contains: 'Refund', mode: 'insensitive' } },
      { body: { contains: 'Refund', mode: 'insensitive' } },
      { tags: { has: 'refund' } },
    ]);
  });

  it('an agent gets a snippet only from a published article; staff-only articles have no link', async () => {
    db.knowledgeArticle.findUnique.mockResolvedValueOnce(article({ status: 'draft' }));
    await expect(kb.snippet(ART_ID, accessOf('CSA') as never)).rejects.toMatchObject({ statusCode: 409 });
    db.knowledgeArticle.findUnique.mockResolvedValueOnce(article({ status: 'published', version: 1 }));
    const s = await kb.snippet(ART_ID, accessOf('CSA') as never);
    expect(s.link).toBe(`/knowledge-base/help/${ART_ID}`);
    expect(s.text).toContain('Refund times');
    db.knowledgeArticle.findUnique.mockResolvedValueOnce(article({ status: 'published', audience: 'staff' }));
    expect((await kb.snippet(ART_ID, accessOf('CSA') as never)).link).toBeNull();
  });

  it('related articles for a case are the published ones of its category', async () => {
    db.supportCase.findUnique.mockResolvedValue({ category: 'payment', zoneId: null, requesterRole: 'user' });
    db.knowledgeArticle.findMany.mockResolvedValue([article({ status: 'published', version: 1 })]);
    const r = await kb.related(CASE_ID, accessOf('CSA') as never);
    expect(db.knowledgeArticle.findMany.mock.calls[0][0].where).toEqual({
      status: 'published',
      category: 'payment',
      audience: { in: ['staff', 'customer'] },
    });
    expect(r.articles).toHaveLength(1);
    expect(r.articles[0]).not.toHaveProperty('body');
  });
});
