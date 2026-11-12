// P0-SEC-5 (K13): KYC uploads need a valid, unexpired signed link.
import request from 'supertest';
import app from '../src/app';
import { signFilePath, signFilePathsDeep } from '../src/app/utils/signedFiles';

const STORED = 'public/uploads/ghana-cards/card-1.jpg';

const query = (signed: string) => signed.slice(signed.indexOf('?'));

describe('anonymous access to KYC files is refused', () => {
  it.each([
    '/uploads/ghana-cards/card-1.jpg',
    '/public/uploads/ghana-cards/card-1.jpg',
    '/Uploads/Ghana-Cards/card-1.jpg',
    '/uploads/profile-pictures/..%2Fghana-cards/card-1.jpg',
    '/uploads/x/../ghana-cards/card-1.jpg',
    '/uploads/ghana%2Dcards/card-1.jpg',
  ])('%s -> 401', async p => {
    const res = await request(app).get(p);
    expect(res.status).toBe(401);
  });

  it('refuses a tampered signature and a link for another file', async () => {
    const q = query(signFilePath(STORED));
    const tampered = q.replace(/sig=./, m => (m.endsWith('A') ? 'sig=B' : 'sig=A'));
    expect((await request(app).get(`/uploads/ghana-cards/card-1.jpg${tampered}`)).status).toBe(401);
    expect((await request(app).get(`/uploads/ghana-cards/card-2.jpg${q}`)).status).toBe(401);
  });

  it('refuses an expired link', async () => {
    const old = signFilePath(STORED, Date.now() - 60 * 60 * 1000);
    expect((await request(app).get(`/uploads/ghana-cards/card-1.jpg${query(old)}`)).status).toBe(401);
  });
});

describe('signed links and other folders', () => {
  it('a valid link passes the check (404 only because the test file does not exist)', async () => {
    const res = await request(app).get(`/${signFilePath(STORED)}`);
    expect(res.status).toBe(404);
  });

  it('non-KYC uploads are not affected', async () => {
    const res = await request(app).get('/uploads/profile-pictures/none.jpg');
    expect(res.status).not.toBe(401);
  });

  it('API responses sign nested KYC paths and leave other values alone', () => {
    const out = signFilePathsDeep({
      user: { ghanaCardId: [STORED], profilePicture: 'public/uploads/profile-pictures/p.jpg' },
      documents: [{ document: 'public/uploads/ghana-cards/licence.pdf' }],
      createdAt: new Date(0),
    });
    expect(out.user.ghanaCardId[0]).toMatch(/^public\/uploads\/ghana-cards\/card-1\.jpg\?exp=\d+&sig=/);
    expect(out.documents[0].document).toContain('?exp=');
    expect(out.user.profilePicture).toBe('public/uploads/profile-pictures/p.jpg');
    expect(out.createdAt).toBeInstanceOf(Date);
  });
});
