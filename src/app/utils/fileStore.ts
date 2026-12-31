// E2E-34 / E2E-37: one place that stores an uploaded buffer. Production always
// uses S3. Outside production, when the S3 settings are absent or the bucket
// refuses the configured keys at the startup probe, files go to local disk
// under public/uploads and are served by the existing static route.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import httpStatus from 'http-status';
import { HeadBucketCommand } from '@aws-sdk/client-s3';
import config from '../config';
import AppError from '../error/AppError';
import { s3Client } from '../constants/aws';
import { sniffUploadKind, UPLOAD_EXTENSION } from '../middleware/fileUpload';
import { uploadToS3 } from './s3';

export type TStoreMode = 's3' | 'local';

const LOCAL_ROOT = path.join('public', 'uploads');
const UNAVAILABLE = 'File storage is unavailable. Try again later.';

export const s3Configured = () =>
  !!(
    config.aws.accessKeyId &&
    config.aws.secretAccessKey &&
    config.aws.region &&
    config.aws.bucket
  );

/** Local disk is never used in production. */
export const localFallbackAllowed = () => config.NODE_ENV !== 'production';

// null = not probed yet: S3 when configured, else local where allowed.
let probed: TStoreMode | null = null;

export const fileStoreMode = (): TStoreMode => {
  if (!localFallbackAllowed()) return 's3';
  if (probed) return probed;
  return s3Configured() ? 's3' : 'local';
};

/** True when files really go to S3 (so S3 deletes make sense). */
export const s3Active = () => fileStoreMode() === 's3' && s3Configured();

/**
 * Multer uploads: S3 in production, and in development only after the startup
 * bucket check succeeded. Otherwise they stay on the local disk.
 */
export const uploadsGoToS3 = () => !localFallbackAllowed() || probed === 's3';

/** Test hook. */
export const resetFileStore = (mode: TStoreMode | null = null) => {
  probed = mode;
};

/**
 * Called once at startup. Outside production: chooses local disk when S3 is
 * not configured or a read-only bucket check fails, and says so once. Logs the
 * error name and HTTP status only, never a key.
 */
export const initFileStore = async (): Promise<TStoreMode> => {
  if (!localFallbackAllowed()) return 's3';
  if (!s3Configured()) {
    probed = 'local';
    console.warn(
      `File storage: S3 is not configured; uploads are saved to ${LOCAL_ROOT} (development only).`,
    );
    return probed;
  }
  try {
    await s3Client.send(new HeadBucketCommand({ Bucket: config.aws.bucket }));
    probed = 's3';
  } catch (error) {
    probed = 'local';
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    console.warn(
      `File storage: the S3 bucket check failed (${e?.name ?? 'Error'}, HTTP ${
        e?.$metadata?.httpStatusCode ?? 'n/a'
      }); uploads are saved to ${LOCAL_ROOT} (development only). Fix the S3 keys or the bucket policy.`,
    );
  }
  return probed;
};

const safeSegment = (segment: string) =>
  segment
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);

/** "images/disposal/<trip>/photo-1" -> a safe relative path under public/uploads. */
export const localRelativePath = (fileName: string, extension: string) => {
  const segments = String(fileName)
    .replace(/\\/g, '/')
    .split('/')
    .map(safeSegment)
    .filter(Boolean);
  if (segments[0] === 'images') segments.shift();
  const last = segments.pop() || 'file';
  const base = path.parse(last).name || 'file';
  const unique = crypto.randomBytes(4).toString('hex');
  return [...segments, `${base}-${unique}${extension}`].join('/');
};

const saveLocal = async (buffer: Buffer, fileName: string) => {
  const kind = sniffUploadKind(buffer.subarray(0, 12));
  if (!kind) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Unsupported file type');
  }
  const relative = localRelativePath(fileName, UPLOAD_EXTENSION[kind]);
  const full = path.join(LOCAL_ROOT, relative);
  try {
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, buffer);
  } catch {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, UNAVAILABLE);
  }
  // Same stored form as the disk uploads ("public/uploads/...").
  return `public/uploads/${relative}`;
};

/**
 * Stores one uploaded file and returns its stored URL or path.
 * `localCopy`: the stored path of a copy multer already wrote to disk; in
 * local mode it is returned as is (no second copy, and a protected folder
 * such as ghana-cards stays protected).
 */
export const storeUpload = async (input: {
  file: { buffer: Buffer; mimetype?: string };
  fileName: string;
  contentType?: string;
  localCopy?: string;
}): Promise<string> => {
  if (fileStoreMode() === 'local') {
    if (input.localCopy) return input.localCopy;
    return saveLocal(input.file.buffer, input.fileName);
  }
  const url = await uploadToS3({
    file: input.file,
    fileName: input.fileName,
    contentType: input.contentType,
  });
  if (!url) throw new AppError(httpStatus.BAD_GATEWAY, UNAVAILABLE);
  return url;
};
