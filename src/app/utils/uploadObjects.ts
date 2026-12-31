// Every multer upload is kept in the private S3 bucket. The database keeps the
// same "public/uploads/<folder>/<file>" path as before; the file itself is the
// S3 object "images/<folder>/<file>". GET /uploads/... streams it from S3, so
// the app, the dashboard and the signed KYC links do not change.
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { NextFunction, Request, Response } from 'express';
import config from '../config';
import { s3Client } from '../constants/aws';
import { toPublicUploadPath } from './filePathSanitizer';
import { s3Active, uploadsGoToS3 } from './fileStore';
import { deleteFromS3, uploadToS3 } from './s3';
import { describeError } from './safeLog';
import { protectedKey } from './signedFiles';

// Plain folder and file names only: no "..", "%", backslash or empty segment.
const STORED_PATH =
  /^(?:public\/)?uploads\/((?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.(png|jpg|webp|pdf))$/;

const CONTENT_TYPE: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/** "public/uploads/feedback/a.jpg" -> "images/feedback/a.jpg", else null. */
export const uploadObjectKey = (stored: string): string | null => {
  const match = STORED_PATH.exec(stored);
  return match ? `images/${match[1]}` : null;
};

const keyOfFile = (filePath: string) => uploadObjectKey(toPublicUploadPath(filePath));

/** Puts one upload in S3 under the key of its stored path. */
export const putUploadObject = async (filePath: string, buffer: Buffer) => {
  const key = keyOfFile(filePath);
  if (!key) throw new Error('Upload path is outside public/uploads');
  await uploadToS3({
    file: { buffer },
    fileName: key,
    contentType: CONTENT_TYPE[path.extname(key).slice(1)],
  });
};

/**
 * Deletes a stored upload: the disk copy (older files, development) and the S3
 * object. Paths outside public/uploads are ignored. Throws when S3 refuses.
 */
export const removeStoredUpload = async (stored: string) => {
  const root = path.resolve('public', 'uploads') + path.sep;
  const full = path.resolve(stored);
  if (!full.startsWith(root)) return;
  await fs.promises.rm(full, { force: true });
  const key = keyOfFile(full);
  if (key && s3Active()) await deleteFromS3(key);
};

/** The same, for clean-ups that must never fail the request. */
export const removeStoredUploadQuietly = async (stored: string) => {
  try {
    await removeStoredUpload(stored);
  } catch (error) {
    console.error('Stored upload not removed:', describeError(error));
  }
};

/**
 * Mount after express.static (older files on disk are served first) and after
 * protectUploads (KYC needs a valid signature).
 */
export const serveUploadObjects = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const stored = req.path.replace(/^\//, '');
  const key = uploadObjectKey(stored);
  if (req.method !== 'GET' || !key || !uploadsGoToS3()) return next();
  try {
    const object = await s3Client.send(
      new GetObjectCommand({ Bucket: config.aws.bucket, Key: key }),
    );
    res.setHeader('Content-Type', CONTENT_TYPE[path.extname(key).slice(1)]);
    if (object.ContentLength !== undefined) {
      res.setHeader('Content-Length', String(object.ContentLength));
    }
    res.setHeader(
      'Cache-Control',
      protectedKey(stored) ? 'private, no-store' : 'private, max-age=3600',
    );
    await pipeline(object.Body as Readable, res);
  } catch (error) {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (res.headersSent) return void res.destroy();
    res.removeHeader('Content-Length');
    res.removeHeader('Cache-Control');
    if (e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return next();
    console.error('Stored upload not served:', describeError(error));
    res.status(502).json({ success: false, message: 'File storage is unavailable' });
  }
};
