import path from 'path';
import config from '../../config';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { removeStoredUpload } from '../../utils/uploadObjects';
import { s3Active } from '../../utils/fileStore';
import { deleteFromS3, getS3KeyFromUrl } from '../../utils/s3';

/** Removes one stored KYC file. Throws when it could not be removed. */
const removeKycFile = async (stored: string) => {
  if (/^https?:/i.test(stored)) {
    const key = stored.includes('.amazonaws.com/') ? getS3KeyFromUrl(stored) : '';
    if (!key || !s3Active()) throw new Error('KYC file location not supported');
    await deleteFromS3(key);
    return;
  }
  const root = path.resolve('public', 'uploads') + path.sep;
  const full = path.resolve(stored);
  if (!full.startsWith(root)) throw new Error('KYC file outside the uploads folder');
  await removeStoredUpload(full);
};

/**
 * STORE-2b: deletes the identity documents of deleted riders whose
 * `kycRetentionUntil` has passed (files first, then the references). When a
 * file cannot be removed the account is left as it is and tried again on the
 * next run. Production only: a development server can share the database but
 * not the files, so it would drop the references and leave the files behind.
 */
export const purgeExpiredKyc = async (now = new Date()) => {
  const result = { purged: 0, failed: 0 };
  if (config.NODE_ENV !== 'production') return result;

  let cursor: string | undefined;
  for (;;) {
    const users = await prisma.user.findMany({
      where: {
        isDeleted: true,
        role: 'rider',
        kycRetentionUntil: { gt: new Date(0), lte: now },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: {
        id: true,
        isDeleted: true,
        kycRetentionUntil: true,
        ghanaCardId: true,
        ghanaCardIdS3: true,
        tricycleLicense: true,
        sanitationPermit: true,
        documents: { select: { document: true } },
      },
      orderBy: { id: 'asc' },
      take: 50,
    });
    if (!users.length) return result;
    cursor = users[users.length - 1].id;

    for (const user of users) {
      // Checked again here: a missing date must never count as expired.
      if (!user.isDeleted || !user.kycRetentionUntil || user.kycRetentionUntil > now) {
        continue;
      }
      try {
        const files = new Set([
          ...user.ghanaCardId,
          ...user.ghanaCardIdS3,
          ...user.tricycleLicense,
          ...user.sanitationPermit,
          ...user.documents.map(d => d.document),
        ]);
        for (const file of files) if (file) await removeKycFile(file);
        await prisma.documents.deleteMany({ where: { userId: user.id } });
        await prisma.user.update({
          where: { id: user.id },
          data: {
            ghanaCardId: [],
            ghanaCardIdS3: [],
            tricycleLicense: [],
            sanitationPermit: [],
            kycRetentionUntil: null, // done: not picked up again
          },
        });
        result.purged++;
      } catch (error) {
        result.failed++;
        console.error('KYC purge failed:', { userId: user.id }, describeError(error));
      }
    }
  }
};
