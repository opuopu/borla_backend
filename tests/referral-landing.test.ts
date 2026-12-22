import request from 'supertest';
import app from '../src/app';
import config from '../src/app/config';

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8)';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const APP_STORE = 'https://apps.apple.com/app/id0000000000';

const open = (agent: string, code = 'brlabc23456') =>
  request(app).get(`/r/${code}`).set('User-Agent', agent);

const refresh = /http-equiv="refresh" content="3;url=([^"]*)"/;

describe('GET /r/:code', () => {
  const original = config.app_store_url;
  beforeEach(() => {
    config.app_store_url = APP_STORE;
  });
  afterAll(() => {
    config.app_store_url = original;
  });

  it('sends Android to Google Play with the install referrer', async () => {
    const res = await open(ANDROID);
    expect(res.status).toBe(200);
    expect(res.text.match(refresh)?.[1]).toContain(
      'referrer=ref%3DBRLABC23456',
    );
    expect(res.text).toContain('borlaborla://ref/BRLABC23456');
    expect(res.text).not.toContain(APP_STORE);
  });

  it('sends iOS to the App Store', async () => {
    const res = await open(IPHONE);
    expect(res.text.match(refresh)?.[1]).toBe(APP_STORE);
    expect(res.text).not.toContain('play.google.com');
  });

  it('keeps iOS on the page while no App Store URL is set', async () => {
    config.app_store_url = undefined;
    const res = await open(IPHONE);
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(refresh);
    expect(res.text).toContain('BRLABC23456');
  });

  it('shows the code and both stores elsewhere', async () => {
    const res = await open(DESKTOP);
    expect(res.text).not.toMatch(refresh);
    expect(res.text).toContain('BRLABC23456');
    expect(res.text).toContain('play.google.com');
    expect(res.text).toContain(APP_STORE);
  });

  it.each(['abc', 'a'.repeat(21), '%3Cscript%3Ealert(1)', 'abc%22def'])(
    'refuses the bad code %s without echoing it',
    async code => {
      const res = await open(ANDROID, code);
      expect(res.status).toBe(404);
      expect(res.text).not.toMatch(refresh);
      expect(res.text).not.toContain('<script');
      expect(res.text).not.toContain('borlaborla://');
    },
  );
});
