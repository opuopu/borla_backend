// SEC-FIX-3: upload type allow-list, safe serving headers, waste image paths.
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import app from '../src/app';
import fileUpload from '../src/app/middleware/fileUpload';
import globalErrorHandler from '../src/app/middleware/globalErrorhandler';
import { bookingValidations } from '../src/app/modules/bookings/booking.validation';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest-of-png-bytes'),
]);
const PDF = Buffer.from('%PDF-1.4 test document');

let dir: string;
let mini: express.Express;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-fix-3-'));
  const up = fileUpload(dir, ['doc']);
  mini = express();
  mini.post('/one', up.single('photo'), (req, res) => {
    res.json({ file: req.file?.filename });
  });
  mini.post('/doc', up.single('doc'), (req, res) => {
    res.json({ file: req.file?.filename });
  });
  mini.use(globalErrorHandler);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('upload type allow-list', () => {
  it('a normal png upload works and is saved with a .png extension', async () => {
    const res = await request(mini).post('/one').attach('photo', PNG, { filename: 'my photo.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.file).toMatch(/\.png$/);
    expect(fs.readdirSync(dir)).toContain(res.body.file);
  });

  it('html content claimed as image/png is rejected and nothing is stored', async () => {
    const before = fs.readdirSync(dir).length;
    const res = await request(mini)
      .post('/one')
      .attach('photo', Buffer.from('<html><script>alert(1)</script></html>'), { filename: 'x.html', contentType: 'image/png' });
    expect(res.status).toBe(400);
    expect(fs.readdirSync(dir).length).toBe(before);
  });

  it('png bytes sent with a .html name get an image extension, never .html', async () => {
    const res = await request(mini).post('/one').attach('photo', PNG, { filename: 'evil.html', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.file).toMatch(/\.png$/);
    expect(res.body.file).not.toMatch(/html/);
  });

  it('svg is rejected by type and by content', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await request(mini).post('/one').attach('photo', svg, { filename: 'a.svg', contentType: 'image/svg+xml' })).status).toBe(400);
    expect((await request(mini).post('/one').attach('photo', svg, { filename: 'a.png', contentType: 'application/octet-stream' })).status).toBe(400);
  });

  it('pdf only on document fields', async () => {
    const asDoc = await request(mini).post('/doc').attach('doc', PDF, { filename: 'l.pdf', contentType: 'application/pdf' });
    expect(asDoc.status).toBe(200);
    expect(asDoc.body.file).toMatch(/\.pdf$/);
    const asPhoto = await request(mini).post('/one').attach('photo', PDF, { filename: 'l.pdf', contentType: 'application/pdf' });
    expect(asPhoto.status).toBe(400);
    const sneaky = await request(mini).post('/one').attach('photo', PDF, { filename: 'l.png', contentType: 'application/octet-stream' });
    expect(sneaky.status).toBe(400);
  });
});

describe('served uploads', () => {
  const folder = path.join(process.cwd(), 'public', 'uploads', 'sec-fix-3-test');
  beforeAll(() => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'old.html'), '<script>alert(1)</script>');
    fs.writeFileSync(path.join(folder, 'ok.png'), PNG);
  });
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('carries nosniff and a sandbox CSP; non-images download', async () => {
    const html = await request(app).get('/uploads/sec-fix-3-test/old.html');
    expect(html.status).toBe(200);
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(html.headers['content-disposition']).toBe('attachment');
    const viaPublic = await request(app).get('/public/uploads/sec-fix-3-test/old.html');
    expect(viaPublic.headers['content-security-policy']).toContain('sandbox');
  });

  it('images are served inline with the same hardening', async () => {
    const png = await request(app).get('/uploads/sec-fix-3-test/ok.png');
    expect(png.status).toBe(200);
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['content-security-policy']).toContain('sandbox');
    expect(png.headers['content-disposition']).toBeUndefined();
  });

  it('KYC files still need a signed link', async () => {
    expect((await request(app).get('/uploads/ghana-cards/c.jpg')).status).toBe(401);
  });
});

describe('booking wasteImages strings', () => {
  const issuesFor = async (wasteImages: unknown[]) => {
    const r = await bookingValidations.createBookingZodSchema.safeParseAsync({ body: { wasteCategory: 'plastic', wasteImages } });
    return r.success ? [] : r.error.issues.filter(i => i.path.includes('wasteImages'));
  };

  it.each(['javascript:alert(1)', 'https://evil/x.png', '//evil/x.png', '/uploads/waste-images/../ghana-cards/c.jpg', '/uploads/ghana-cards/c.jpg', 'data:image/png;base64,AAAA'])('%s is rejected', async v => {
    expect((await issuesFor([v])).length).toBeGreaterThan(0);
  });

  it.each(['public/uploads/waste-images/a-1-2.png', '/uploads/waste-images/a-1-2.jpg'])('%s is accepted', async v => {
    expect(await issuesFor([v])).toHaveLength(0);
  });
});
