import fs from 'fs';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import { removeStoredUploadQuietly } from '../../utils/uploadObjects';

// MA-1z2: delete files uploaded by multer when the request is then refused
// (403/409/validation), so rejected chat sends leave no orphan images.
export const removeUploadedFiles = (files: unknown): void => {
  if (!Array.isArray(files)) return;
  for (const file of files as Array<{ path?: string }>) {
    if (!file?.path) continue;
    try {
      fs.unlinkSync(file.path);
    } catch {
      // not on the disk: the file is in S3
    }
    void removeStoredUploadQuietly(file.path);
  }
};

// Wraps a middleware (e.g. validateRequest) so its failure also removes the uploads.
export const discardUploadsOnError =
  (middleware: RequestHandler): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) => {
    middleware(req, res, (err?: unknown) => {
      if (err) removeUploadedFiles(req.files);
      next(err);
    });
  };
