import config from '@app/config';

// Guards the harness itself: if this fails, tests could reach the shared
// Atlas database or a live payment provider.
describe('test environment isolation', () => {
  it('does not use the database from .env', () => {
    expect(config.NODE_ENV).toBe('test');
    expect(config.database_url).not.toMatch(/mongodb\.net/);
    expect(process.env.DATABASE_URL).not.toMatch(/mongodb\.net/);
  });

  it('has no live Hubtel credentials', () => {
    expect(process.env.HUBTEL_CLIENT_ID).toBe('');
    expect(process.env.HUBTEL_CLIENT_SECRET).toBe('');
    expect(process.env.HUBTEL_API_KEY).toBe('');
  });
});
