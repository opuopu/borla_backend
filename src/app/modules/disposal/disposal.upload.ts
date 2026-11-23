import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import { uploadToS3 } from '../../utils/s3';
import { EVIDENCE_MAX_BYTES } from './disposal.constants';

export type TUpload = { buffer: Buffer; mimetype: string; size: number };

/** One evidence file to S3 under the trip's folder (max 5 MB). */
export const uploadEvidenceFile = async (tripId: string, kind: string, file: TUpload) => {
  if (file.size > EVIDENCE_MAX_BYTES) {
    throw new AppError(httpStatus.BAD_REQUEST, 'File is too large (max 5 MB)');
  }
  const url = await uploadToS3({
    file,
    fileName: `images/disposal/${tripId}/${kind}-${Date.now()}`,
  });
  if (!url) throw new AppError(httpStatus.BAD_REQUEST, 'File upload failed');
  return url;
};
