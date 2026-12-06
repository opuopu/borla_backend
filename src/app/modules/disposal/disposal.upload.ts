import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import { storeUpload } from '../../utils/fileStore';
import { EVIDENCE_MAX_BYTES } from './disposal.constants';

export type TUpload = { buffer: Buffer; mimetype: string; size: number };

/** One evidence file to the file store under the trip's folder (max 5 MB). */
export const uploadEvidenceFile = async (tripId: string, kind: string, file: TUpload) => {
  if (file.size > EVIDENCE_MAX_BYTES) {
    throw new AppError(httpStatus.BAD_REQUEST, 'File is too large (max 5 MB)');
  }
  return storeUpload({
    file,
    fileName: `images/disposal/${tripId}/${kind}-${Date.now()}`,
  });
};
