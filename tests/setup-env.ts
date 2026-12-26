// Loaded by Jest before every test file (jest.config.js `setupFiles`).
// src/app/config loads the developer's .env, which points at the shared Atlas
// database and holds live provider credentials. dotenv never overrides a key
// that is already present in process.env (even an empty one), so pinning the
// keys here makes the .env values unreachable from tests.
// Tests must mock Prisma, or set TEST_DATABASE_URL to a dedicated test database.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  'mongodb://127.0.0.1:1/borla_test_unreachable';
process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.JWT_ACCESS_EXPIRES_IN = '1h';
process.env.JWT_REFRESH_EXPIRES_IN = '1d';
process.env.BCRYPT_SALT_ROUNDS = '4';

// External services: blank so no test can reach a real provider.
const blanked = [
  'HUBTEL_ENV', // a developer .env set to sandbox must not change the URLs under test
  'HUBTEL_API_ID',
  'HUBTEL_API_KEY',
  'HUBTEL_CLIENT_ID',
  'HUBTEL_CLIENT_SECRET',
  'HUBTEL_POS_ID',
  'HUBTEL_PREPAID_ID',
  'HUBTEL_SENDER_ID',
  'PAYSTACK_SECRET_KEY',
  'STRIPE_API_KEY',
  'STRIPE_API_SECRET',
  'TERMII_API_KEY',
  'TERMII_SENDER_ID',
  'TERMII_CHANNEL',
  'S3_BUCKET_ACCESS_KEY',
  'S3_BUCKET_SECRET_ACCESS_KEY',
  'NODEMAILER_HOST_EMAIL',
  'NODEMAILER_HOST_PASS',
  'ADMIN_MAIL',
  'ADMIN_PASSWORD',
  'SUPPORT_INBOUND_SECRET',
  'GOOGLE_WEB_CLIENT_ID',
  'GOOGLE_ANDROID_CLIENT_ID',
  'GOOGLE_IOS_CLIENT_ID',
  'APPLE_BUNDLE_ID',
  'APPLE_SERVICE_ID',
  'APNS_KEY_P8',
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_BUNDLE_ID',
];
for (const key of blanked) process.env[key] = '';

// The S3 client is built at import time and needs a region; a dummy bucket
// keeps any accidental upload from reaching the real one.
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_BUCKET_NAME = 'borla-test-bucket-unused';
