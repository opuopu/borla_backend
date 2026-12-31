// Uploads are kept in S3: stored path, private KYC links, failures, clean-up.
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import express from 'express';
import request from 'supertest';

const mockSend = jest.fn();
jest.mock('@app/constants/aws', () => ({
  s3Client: { send: (...a: unknown[]) => mockSend(...a) },
}));

import app from '../src/app';
import config from '@app/config';
import fileUpload from '@app/middleware/fileUpload';
import { resetFileStore } from '@app/utils/fileStore';
import { signFilePath } from '@app/utils/signedFiles';
import { removeStoredUpload, uploadObjectKey } from '@app/utils/uploadObjects';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200_000, 7)]);
const DIR = 'public/uploads/_s3-test';
const cfg = config as any;
const original = { ...cfg.aws };

const uploader = express();
uploader.post('/up', fileUpload(DIR).array('photos', 5), (req, res) => {
  const files = req.files as Express.Multer.File[];
  res.json(files.map(f => ({ path: f.path.replace(/\\/g, '/'), size: f.size })));
});
uploader.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err.statusCode ?? 400).json({ code: err.code, message: err.message });
});

const sent = (name: string) =>
  mockSend.mock.calls.map(c => c[0]).filter(c => c.constructor.name === name);

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({});
  resetFileStore('s3');
  Object.assign(cfg.aws, { accessKeyId: 'K', secretAccessKey: 'S', region: 'af-south-1', bucket: 'b' });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  resetFileStore();
  Object.assign(cfg.aws, original);
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe('upload', () => {
  it('puts the whole file in S3, keeps the usual path and writes nothing to disk', async () => {
    const res = await request(uploader)
      .post('/up')
      .attach('photos', JPEG, { filename: 'front side.jpg', contentType: 'image/jpeg' })
      .attach('photos', JPEG, { filename: 'back.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0].path).toMatch(/^public\/uploads\/_s3-test\/front_side-\d+-[0-9a-f]{12}\.jpg$/);
    const puts = sent('PutObjectCommand');
    expect(puts.map(p => p.input.Key).sort()).toEqual(
      res.body.map((f: any) => uploadObjectKey(f.path)).sort(),
    );
    expect(puts[0].input.Body.equals(JPEG)).toBe(true);
    expect(puts[0].input.ContentType).toBe('image/jpeg');
    expect(puts[0].input.ACL).toBeUndefined();
    expect(fs.existsSync(DIR)).toBe(false);
  });

  it('refuses a file that is not an image and a file over 5 MB, storing neither', async () => {
    const fake = await request(uploader)
      .post('/up')
      .attach('photos', Buffer.from('<html>not a photo</html>'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(fake.status).toBe(400);
    const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]);
    const large = await request(uploader)
      .post('/up')
      .attach('photos', big, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(large.body.code).toBe('LIMIT_FILE_SIZE');
    expect(sent('PutObjectCommand')).toHaveLength(0);
  });

  it('answers 502 when S3 refuses the file', async () => {
    mockSend.mockRejectedValue(new Error('denied'));
    const res = await request(uploader)
      .post('/up')
      .attach('photos', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(502);
  });

  it('still uses the disk in development without S3', async () => {
    resetFileStore('local');
    const res = await request(uploader)
      .post('/up')
      .attach('photos', JPEG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(fs.readFileSync(res.body[0].path).equals(JPEG)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('reading', () => {
  const CARD = 'public/uploads/ghana-cards/card-1.jpg';
  const body = () => ({ Body: Readable.from([JPEG]), ContentLength: JPEG.length });

  it('never asks S3 for a KYC file without a valid link', async () => {
    for (const p of [
      '/uploads/ghana-cards/card-1.jpg',
      '/public/uploads/ghana-cards/card-1.jpg',
      '/uploads/x/../ghana-cards/card-1.jpg',
      '/uploads/x/..%2Fghana-cards/card-1.jpg',
      '/uploads/ghana%2Dcards/card-1.jpg',
      '/Uploads/Ghana-Cards/card-1.jpg',
      '//uploads/ghana-cards/card-1.jpg',
      '/uploads//ghana-cards/card-1.jpg',
    ]) {
      const res = await request(app).get(p);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('streams a KYC file with a valid link and forbids caching', async () => {
    mockSend.mockResolvedValue(body());
    const res = await request(app).get(`/${signFilePath(CARD)}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.equals(JPEG)).toBe(true);
    expect(sent('GetObjectCommand')[0].input).toEqual({ Bucket: 'b', Key: 'images/ghana-cards/card-1.jpg' });
  });

  it('answers 404 for a missing file and 502 when S3 fails', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NoSuchKey' }));
    expect((await request(app).get('/uploads/feedback/a.jpg')).status).toBe(404);
    mockSend.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).get('/uploads/feedback/a.jpg')).status).toBe(502);
  });

  it('cannot reach other objects in the bucket', () => {
    for (const p of [
      'db-backups/a.jpg',
      'public/uploads/../db-backups/a.jpg',
      'public/uploads/a.jpg',
      'public/uploads/x/a.gz',
    ]) {
      expect(uploadObjectKey(p)).toBeNull();
    }
  });
});

describe('deleting', () => {
  it('removes the S3 object and any disk copy, and nothing outside uploads', async () => {
    fs.mkdirSync(DIR, { recursive: true });
    const file = path.join(DIR, 'old.jpg');
    fs.writeFileSync(file, JPEG);
    await removeStoredUpload(`${DIR}/old.jpg`);
    expect(fs.existsSync(file)).toBe(false);
    expect(sent('DeleteObjectCommand')[0].input.Key).toBe('images/_s3-test/old.jpg');
    mockSend.mockClear();
    await removeStoredUpload('package.json');
    expect(fs.existsSync('package.json')).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
