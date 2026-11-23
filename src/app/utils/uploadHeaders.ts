// SEC-FIX-3: files under /uploads (and /public/uploads) can never run as a
// page. nosniff + a sandboxing CSP on every response, and anything that is not
// a plain image is sent as a download. Mount after protectUploads, before
// express.static.
import path from 'path';
import { NextFunction, Request, Response } from 'express';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export const isUploadPath = (rawPath: string): boolean => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const normalized = path.posix.normalize('/' + decoded.replace(/\\/g, '/'));
  return /^\/(?:public\/)?uploads\//i.test(normalized);
};

export const uploadHeaders = (req: Request, res: Response, next: NextFunction) => {
  if (isUploadPath(req.path)) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    const ext = path.extname(req.path).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      res.setHeader('Content-Disposition', 'attachment');
    }
  }
  next();
};
