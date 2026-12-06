// E2E-FIX-S2: file store fallback (E2E-34/37), `data: null` (E2E-27) and
// draft legal pages (E2E-23).
import fs from 'fs';
import path from 'path';

const mockSend = jest.fn();
jest.mock('@app/constants/aws', () => ({
  s3Client: { send: (...a: unknown[]) => mockSend(...a) },
}));
jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));

import config from '@app/config';
import {
  fileStoreMode,
  initFileStore,
  localRelativePath,
  resetFileStore,
  storeUpload,
} from '@app/utils/fileStore';
import sendResponse from '@app/utils/sendResponse';
import { isDraftContent } from '@app/modules/contentPages/contentPages.service';

const cfg = config as any;
const original = { env: cfg.NODE_ENV, aws: { ...cfg.aws } };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)]);
const TEST_DIR = path.join('public', 'uploads', '_filestore-test');
const withS3 = () =>
  Object.assign(cfg.aws, {
    accessKeyId: 'TESTKEYID',
    secretAccessKey: 'TESTSECRETVALUE',
    region: 'eu-west-1',
    bucket: 'b',
  });

let warn: jest.SpyInstance;
beforeEach(() => {
  mockSend.mockReset();
  resetFileStore();
  cfg.NODE_ENV = 'test';
  Object.assign(cfg.aws, { accessKeyId: '', secretAccessKey: '', region: '', bucket: '' });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  cfg.NODE_ENV = original.env;
  Object.assign(cfg.aws, original.aws);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('file store', () => {
  it('saves to local disk outside production when S3 is not configured', async () => {
    expect(await initFileStore()).toBe('local');
    expect(warn).toHaveBeenCalledTimes(1);
    const stored = await storeUpload({
      file: { buffer: JPEG },
      fileName: 'images/_filestore-test/photo-1',
    });
    expect(stored).toMatch(/^public\/uploads\/_filestore-test\/photo-1-[0-9a-f]{8}\.jpg$/);
    expect(fs.readFileSync(stored).equals(JPEG)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('falls back when the bucket refuses the keys at startup, without logging them', async () => {
    withS3();
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('denied'), {
        name: 'Forbidden',
        $metadata: { httpStatusCode: 403 },
      }),
    );
    expect(await initFileStore()).toBe('local');
    expect(fileStoreMode()).toBe('local');
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('403');
    expect(line).not.toContain('TESTKEYID');
    expect(line).not.toContain('TESTSECRETVALUE');
  });

  it('uses S3 when the probe passes, and a failed upload is 502 with a safe message', async () => {
    withS3();
    mockSend.mockResolvedValueOnce({});
    expect(await initFileStore()).toBe('s3');
    mockSend.mockResolvedValueOnce({});
    await expect(
      storeUpload({ file: { buffer: JPEG }, fileName: 'images/x/y' }),
    ).resolves.toBe('https://b.s3.eu-west-1.amazonaws.com/images/x/y');
    mockSend.mockRejectedValueOnce(new Error('AccessDenied for TESTKEYID'));
    await expect(
      storeUpload({ file: { buffer: JPEG }, fileName: 'images/x/y' }),
    ).rejects.toMatchObject({
      statusCode: 502,
      message: 'File storage is unavailable. Try again later.',
    });
  });

  it('never uses local disk in production', async () => {
    cfg.NODE_ENV = 'production';
    expect(await initFileStore()).toBe('s3');
    expect(fileStoreMode()).toBe('s3');
    mockSend.mockRejectedValueOnce(new Error('no credentials'));
    await expect(
      storeUpload({ file: { buffer: JPEG }, fileName: 'images/_filestore-test/y' }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(fs.existsSync(TEST_DIR) && fs.readdirSync(TEST_DIR).some(f => f.startsWith('y-'))).toBe(false);
  });

  it('returns the existing disk copy in local mode and refuses unknown bytes', async () => {
    await initFileStore();
    await expect(
      storeUpload({
        file: { buffer: JPEG },
        fileName: 'images/user/ghana-cards/a.jpg',
        localCopy: 'public/uploads/ghana-cards/a.jpg',
      }),
    ).resolves.toBe('public/uploads/ghana-cards/a.jpg');
    await expect(
      storeUpload({
        file: { buffer: Buffer.from('<script>alert(1)</script>') },
        fileName: 'images/_filestore-test/x',
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('keeps a hostile file name inside the uploads folder', () => {
    const rel = localRelativePath('images/../../etc/..\\passwd.php', '.jpg');
    expect(rel.split('/')).not.toContain('..');
    expect(rel.endsWith('.jpg')).toBe(true);
    expect(rel).not.toContain('.php');
  });
});

describe('sendResponse nullable (E2E-27)', () => {
  const run = (data: unknown, nullable?: boolean) => {
    const json = jest.fn();
    const res: any = { status: jest.fn(() => ({ json })) };
    sendResponse(res, { statusCode: 200, success: true, data, nullable });
    return json.mock.calls[0][0].data;
  };
  it('sends null only when asked', () => {
    expect(run(null, true)).toBeNull();
    expect(run(null)).toEqual({});
    expect(run({ id: 1 }, true)).toEqual({ id: 1 });
  });
});

describe('legal page drafts (E2E-23)', () => {
  it('treats empty and placeholder texts as drafts', () => {
    expect(isDraftContent('')).toBe(true);
    expect(isDraftContent(null)).toBe(true);
    expect(isDraftContent('This is Terms and condition page')).toBe(true);
    expect(isDraftContent('<p>' + '&nbsp;'.repeat(100) + '</p>')).toBe(true);
    expect(isDraftContent('Clause. '.repeat(60))).toBe(false);
  });
});
