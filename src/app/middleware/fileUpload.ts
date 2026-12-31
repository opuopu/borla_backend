import { Request } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer, { StorageEngine } from 'multer';
import AppError from '../error/AppError';
import httpStatus from 'http-status';
import { toPublicUploadPath } from '../utils/filePathSanitizer';
import { uploadsGoToS3 } from '../utils/fileStore';
import { putUploadObject, removeStoredUpload } from '../utils/uploadObjects';

// SEC-FIX-3: the saved extension comes from the file's own bytes and a server
// allow-list, never from the client filename or Content-Type.
export type UploadKind = 'png' | 'jpeg' | 'webp' | 'pdf';

export const UPLOAD_EXTENSION: Record<UploadKind, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
  pdf: '.pdf',
};

// Claimed Content-Type -> kind. octet-stream means "unknown": the bytes decide.
const CLAIMED_KIND: Record<string, UploadKind | 'any'> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'application/octet-stream': 'any',
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const sniffUploadKind = (head: Buffer): UploadKind | null => {
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'jpeg';
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  if (head.length >= 5 && head.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'pdf';
  }
  return null;
};

const reject = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);

const safeBase = (originalname: string, fieldname: string) => {
  const base = path.parse(String(originalname || '')).name;
  const cleaned = base
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return cleaned || fieldname.replace(/[^A-Za-z0-9_-]+/g, '_') || 'file';
};

// Storage that reads the first bytes before writing, checks them against the
// claimed type and the field's allow-list, and names the file itself. The file
// goes to S3 (the server disk is not used) or, in development, to the disk.
const sniffingStorage = (
  resolveDir: (req: Request, file: Express.Multer.File) => string | null,
  documentFields: string[],
): StorageEngine => ({
  _handleFile(req, file, cb) {
    const dir = resolveDir(req as Request, file);
    if (!dir) {
      cb(new Error(`No upload directory configured for field: ${file.fieldname}`));
      return;
    }
    const claimed = CLAIMED_KIND[String(file.mimetype).toLowerCase()];
    const stream = file.stream;
    const chunks: Buffer[] = [];
    let len = 0;
    let started = false;
    let ended = false;

    const start = () => {
      if (started) return;
      started = true;
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      const head = Buffer.concat(chunks);
      const kind = sniffUploadKind(head);
      if (!kind) return cb(reject('Unsupported file type (png, jpg, webp only)'));
      if (claimed !== 'any' && claimed !== kind) {
        return cb(reject('File content does not match its declared type'));
      }
      if (kind === 'pdf' && !documentFields.includes(file.fieldname)) {
        return cb(reject('PDF is only accepted for document fields'));
      }
      const suffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      const filename = `${safeBase(file.originalname, file.fieldname)}-${suffix}${UPLOAD_EXTENSION[kind]}`;
      const finalPath = path.join(dir, filename);
      if (uploadsGoToS3()) {
        const parts: Buffer[] = [head];
        const finish = () => {
          // Over the size limit: multer reports it, nothing is stored.
          if ((stream as { truncated?: boolean }).truncated) {
            return cb(new multer.MulterError('LIMIT_FILE_SIZE', file.fieldname));
          }
          const buffer = Buffer.concat(parts);
          putUploadObject(finalPath, buffer).then(
            () => cb(null, { destination: dir, filename, path: finalPath, size: buffer.length, buffer }),
            cb,
          );
        };
        if (ended) return finish();
        stream.on('data', (chunk: Buffer) => parts.push(chunk));
        stream.on('end', finish);
        stream.on('error', cb);
        stream.resume();
        return;
      }
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        return cb(err as Error);
      }
      const out = fs.createWriteStream(finalPath);
      out.on('error', cb);
      out.on('finish', () =>
        cb(null, { destination: dir, filename, path: finalPath, size: out.bytesWritten }),
      );
      out.write(head);
      if (ended) out.end();
      else stream.pipe(out);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      len += chunk.length;
      if (len >= 12) {
        stream.pause();
        start();
      }
    };
    const onEnd = () => {
      ended = true;
      start();
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
  },
  _removeFile(_req, file, cb) {
    if (!file.path) return cb(null);
    removeStoredUpload(toPublicUploadPath(file.path)).then(() => cb(null), cb);
  },
});

const typeFilter =
  (documentFields: string[]) =>
  (req: Request, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
    const claimed = CLAIMED_KIND[String(file.mimetype).toLowerCase()];
    const ok =
      claimed === 'any' ||
      (claimed === 'pdf' ? documentFields.includes(file.fieldname) : claimed !== undefined);
    if (ok) return cb(null, true);
    cb(
      new AppError(
        httpStatus.BAD_REQUEST,
        'Unsupported file type (png, jpg, webp; rider documents also accept PDF)',
      ),
    );
  };

const fileUpload = (uploadDirectory: string, documentFields: string[] = []) =>
  multer({
    storage: sniffingStorage(() => uploadDirectory, documentFields),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: typeFilter(documentFields),
  });
export default fileUpload;

/**
 * Create a multer upload middleware with dynamic destinations based on field name
 * @param destinationMap - Object mapping field names to their upload directories
 */
export const fileUploadMulti = (destinationMap: Record<string, string>) =>
  multer({
    storage: sniffingStorage((_req, file) => destinationMap[file.fieldname] || null, []),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: typeFilter([]),
  });
