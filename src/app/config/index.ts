import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.join((process.cwd(), '.env')) });

const aws = {
  accessKeyId: process.env.S3_BUCKET_ACCESS_KEY,
  secretAccessKey: process.env.S3_BUCKET_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
  bucket: process.env.AWS_BUCKET_NAME,
};

const admin_credentials = {
  email: process.env.ADMIN_MAIL,
  password: process.env.ADMIN_PASSWORD,
};

export default {
  NODE_ENV: process.env.NODE_ENV,
  port: process.env.PORT,
  ip: process.env.IP,
  database_url: process.env.DATABASE_URL,
  // P0-RT-4: Socket.IO adapter and presence; required in production.
  redis_url: process.env.REDIS_URL,
  server_url: process.env.SERVER_URL,
  client_Url: process.env.CLIENT_URL,
  // E2E-7 (optional): URL scheme of the mobile app for the "Return to the app"
  // link on the payment return pages. Default `borlaborla`.
  app_deep_link_scheme: process.env.APP_DEEP_LINK_SCHEME,
  // MA-REF-LINK (optional): https App Store page of the iOS app, used by `/r/:code`.
  app_store_url: process.env.APP_STORE_URL,
  // P0-SEC-4 hardening (all optional; defaults in middleware/security.ts)
  cors_origins: process.env.CORS_ORIGINS,
  json_body_limit: process.env.JSON_BODY_LIMIT,
  trust_proxy: process.env.TRUST_PROXY,
  rate_limit_per_minute: process.env.RATE_LIMIT_PER_MINUTE,
  auth_rate_limit_per_15_min: process.env.AUTH_RATE_LIMIT_PER_15_MIN,
  // P0-SEC-5 signed KYC file links (optional)
  file_url_secret: process.env.FILE_URL_SECRET,
  file_url_ttl_seconds: process.env.FILE_URL_TTL_SECONDS,
  // P2-SEC-1: key for staff 2FA secrets (optional; derived from the access secret with a warning)
  two_factor_enc_key: process.env.TWO_FACTOR_ENC_KEY,
  // P0-RT-5: Firebase service-account key (JSON string or base64) for push. Optional; push is off without it.
  firebase_service_account_json: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
  // IOS-PUSH-1: APNs token auth for iOS push (.p8 as PEM or base64). Optional; iOS push is off without the first three.
  apns_key_p8: process.env.APNS_KEY_P8,
  apns_key_id: process.env.APNS_KEY_ID,
  apns_team_id: process.env.APNS_TEAM_ID,
  apns_bundle_id: process.env.APNS_BUNDLE_ID || 'com.23itconsult.borlaborla',
  // MA-1x: Google Places key (optional; the places proxy answers 503 PLACES_NOT_CONFIGURED without it).
  google_places_api_key: process.env.GOOGLE_PLACES_API_KEY,
  // MA-3d: Google/Apple sign-in audiences (optional; each endpoint answers 503 SOCIAL_AUTH_NOT_CONFIGURED without them).
  google_web_client_id: process.env.GOOGLE_WEB_CLIENT_ID,
  google_android_client_id: process.env.GOOGLE_ANDROID_CLIENT_ID,
  google_ios_client_id: process.env.GOOGLE_IOS_CLIENT_ID,
  apple_bundle_id: process.env.APPLE_BUNDLE_ID,
  apple_service_id: process.env.APPLE_SERVICE_ID,
  bcrypt_salt_rounds: process.env.BCRYPT_SALT_ROUNDS,
  jwt_access_secret: process.env.JWT_ACCESS_SECRET,
  jwt_refresh_secret: process.env.JWT_REFRESH_SECRET,
  jwt_access_expires_in: process.env.JWT_ACCESS_EXPIRES_IN,
  jwt_refresh_expires_in: process.env.JWT_REFRESH_EXPIRES_IN,
  nodemailer_host_email: process.env.NODEMAILER_HOST_EMAIL,
  nodemailer_host_pass: process.env.NODEMAILER_HOST_PASS,
  // P2-SUP-3: shared secret of the inbound support email webhook (optional; the route is off without it).
  support_inbound_secret: process.env.SUPPORT_INBOUND_SECRET,
  // MA-4c: Sentry crash reporting (optional; not initialised without a DSN).
  sentry_dsn: process.env.SENTRY_DSN,
  socket_port: process.env.SOCKET_PORT,
  HUBTEL_POS_ID: process.env.HUBTEL_POS_ID,
  HUBTEL_PREPAID_ID: process.env.HUBTEL_PREPAID_ID,
  HUBTEL_CLIENT_ID: process.env.HUBTEL_CLIENT_ID,
  HUBTEL_CLIENT_SECRET: process.env.HUBTEL_CLIENT_SECRET,
  HUBTEL_SENDER_ID: process.env.HUBTEL_SENDER_ID,
  // Payments use the "API ID / API Key" pair (Programmable API Keys ->
  // Payment Keys). HUBTEL_CLIENT_ID/SECRET are the SMS keys and do not work
  // for payments (Hubtel Authentication page). HUBTEL_POS_ID = Collection
  // Account Number, HUBTEL_PREPAID_ID = Disbursement Account Number.
  HUBTEL_API_ID: process.env.HUBTEL_API_ID,
  HUBTEL_API_KEY: process.env.HUBTEL_API_KEY,
  // P1-MON-HUB (CD-116): optional, `sandbox` or `production` (default). Read
  // through `hubtelEnv()` in utils/hubtel.ts, which builds every Hubtel URL.
  HUBTEL_ENV: process.env.HUBTEL_ENV,
  aws,
  admin_credentials,
};
