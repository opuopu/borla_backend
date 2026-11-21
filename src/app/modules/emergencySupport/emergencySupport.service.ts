import AppError from 'app/error/AppError';
import prisma from 'app/shared/prisma';
import httpStatus from 'http-status';
import { Prisma } from '@prisma/client';
import { describeError } from '../../utils/safeLog';
import { openFromEmergency, reviewRequired } from '../supportCases/supportCase.safety';
import {
  ICreateEmergencySupport,
  IEmergencySupportQuery,
  IUpdateEmergencySupportStatus,
} from './emergencySupport.interface';

const createEmergencySupport = async (
  userId: string,
  payload: ICreateEmergencySupport,
) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      email: true,
      phoneNumber: true,
      role: true,
      zoneId: true,
    },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User profile not found');
  }

  const { phoneNumber, ...incident } = payload;
  const contactPhoneNumber = phoneNumber || user.phoneNumber;
  if (!contactPhoneNumber) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Please add a phone number to your profile before requesting emergency support',
    );
  }

  // MA-5d2: a linked job must be the reporter's own (customer or assigned rider).
  if (incident.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: incident.bookingId },
      select: { userId: true, riderId: true },
    });
    if (!booking || (booking.userId !== userId && booking.riderId !== userId)) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'You can only link an emergency to your own pickup',
        '',
        'EMERGENCY_BOOKING_NOT_OWNED',
      );
    }
  }

  const report = await prisma.emergencySupport.create({
    data: {
      userId,
      ...incident,
      description: incident.description ?? '',
      location: payload.location as unknown as Prisma.InputJsonValue,
      contactName: user.name,
      contactPhoneNumber,
      contactEmail: user.email,
    },
    include: {
      user: {
        select: { id: true, name: true, email: true, phoneNumber: true },
      },
    },
  });

  // P2-SUP-7 (CD-87): the report opens its Emergency & Safety case and alerts the
  // responders at once. A failure here never loses the report itself.
  try {
    const supportCase = await openFromEmergency(
      { id: report.id, userId, bookingId: report.bookingId },
      { role: user.role, zoneId: user.zoneId },
    );
    return { ...report, caseId: supportCase.id };
  } catch (e) {
    console.error('Emergency safety case not opened:', describeError(e));
    return report;
  }
};

const getEmergencySupports = async (query: IEmergencySupportQuery) => {
  const page = Number(query.page) > 0 ? Number(query.page) : 1;
  const requestedLimit = Number(query.limit) > 0 ? Number(query.limit) : 10;
  const limit = Math.min(requestedLimit, 100);
  const skip = (page - 1) * limit;
  const where = query.status ? { status: query.status } : {};

  const [data, total] = await Promise.all([
    prisma.emergencySupport.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            role: true,
          },
        },
        resolvedBy: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    }),
    prisma.emergencySupport.count({ where }),
  ]);

  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
    },
  };
};

const updateEmergencySupportStatus = async (
  id: string,
  adminId: string,
  payload: IUpdateEmergencySupportStatus,
) => {
  const incident = await prisma.emergencySupport.findUnique({ where: { id } });

  if (!incident) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      'Emergency support incident not found',
    );
  }

  // P2-SUP-7: one case history. The report is not resolved while its serious safety case
  // still waits for a CX Supervisor or Operations Manager review.
  if (payload.status === 'resolved' && incident.caseId) {
    const linked = await prisma.supportCase.findUnique({
      where: { id: incident.caseId },
      select: { category: true, serious: true, reviewedAt: true, status: true },
    });
    if (linked && linked.status !== 'closed' && reviewRequired(linked)) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'The linked safety case needs a CX Supervisor or Operations Manager review first',
        '',
        'SAFETY_REVIEW_REQUIRED',
      );
    }
  }

  return prisma.emergencySupport.update({
    where: { id },
    data: {
      status: payload.status,
      resolvedAt: payload.status === 'resolved' ? new Date() : null,
      resolvedById: payload.status === 'resolved' ? adminId : null,
    },
    include: {
      user: {
        select: { id: true, name: true, email: true, phoneNumber: true },
      },
      resolvedBy: {
        select: { id: true, name: true, email: true, role: true },
      },
    },
  });
};

export const emergencySupportServices = {
  createEmergencySupport,
  getEmergencySupports,
  updateEmergencySupportStatus,
};
