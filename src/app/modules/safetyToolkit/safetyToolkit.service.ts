import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import httpStatus from 'http-status';
import { ISafetyToolkitSection } from './safetyToolkit.interface';

const createSection = async (payload: ISafetyToolkitSection) => {
  return prisma.safetyToolkitSection.create({
    data: { title: payload.title, items: payload.items },
  });
};
const getAllSections = async () => {
  return prisma.safetyToolkitSection.findMany({
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
};
const ensureSection = async (id: string) => {
  const section = await prisma.safetyToolkitSection.findUnique({
    where: { id },
  });
  if (!section)
    throw new AppError(
      httpStatus.NOT_FOUND,
      'Safety toolkit section not found',
    );
};
const updateSection = async (
  id: string,
  payload: Partial<ISafetyToolkitSection>,
) => {
  await ensureSection(id);
  return prisma.safetyToolkitSection.update({ where: { id }, data: payload });
};
const deleteSection = async (id: string) => {
  await ensureSection(id);
  await prisma.safetyToolkitSection.delete({ where: { id } });
  return {};
};
// MA-0s: what an acceptance records. The toolkit has no version number, so the
// version is the latest section `updatedAt` and the ids are the sections shown.
const buildAcceptance = async () => {
  const sections = await prisma.safetyToolkitSection.findMany({
    select: { id: true, updatedAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const latest = sections.reduce(
    (max, s) => Math.max(max, new Date(s.updatedAt).getTime()),
    0,
  );
  return {
    safetyToolkitAcceptedAt: new Date(),
    safetyToolkitAcceptedVersion: latest ? new Date(latest).toISOString() : null,
    safetyToolkitAcceptedSectionIds: sections.map(s => s.id),
  };
};

const acceptanceSelect = {
  safetyToolkitAcceptedAt: true,
  safetyToolkitAcceptedVersion: true,
  safetyToolkitAcceptedSectionIds: true,
} as const;

// POST /safety-toolkit/accept (rider). Idempotent: the first acceptance is
// kept; a repeat returns it unchanged. No expiry or re-acceptance rule exists.
const acceptToolkit = async (riderId: string) => {
  const current = await prisma.user.findUnique({
    where: { id: riderId },
    select: acceptanceSelect,
  });
  if (!current) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (current.safetyToolkitAcceptedAt) return current;

  // Guarded write, so two parallel calls record one acceptance.
  await prisma.user.updateMany({
    where: {
      id: riderId,
      OR: [
        { safetyToolkitAcceptedAt: { isSet: false } },
        { safetyToolkitAcceptedAt: null },
      ],
    },
    data: await buildAcceptance(),
  });
  return prisma.user.findUnique({
    where: { id: riderId },
    select: acceptanceSelect,
  });
};

export const safetyToolkitServices = {
  buildAcceptance,
  acceptToolkit,
  createSection,
  getAllSections,
  updateSection,
  deleteSection,
};
