import prisma from '../../shared/prisma';

// P0-RT-5: at most this many devices per user (the newest by lastSeenAt stay).
export const MAX_DEVICES_PER_USER = 10;

type RegisterInput = {
  platform: 'android' | 'ios';
  token: string;
  appVersion?: string;
};

/**
 * Register or refresh a device token. The token is unique: one seen under
 * another user moves to the caller (a shared phone after a re-login).
 */
const registerDevice = async (userId: string, input: RegisterInput) => {
  const data = {
    userId,
    platform: input.platform,
    appVersion: input.appVersion ?? null,
    lastSeenAt: new Date(),
  };
  const device = await (prisma as any).device.upsert({
    where: { token: input.token },
    create: { token: input.token, ...data },
    update: data,
  });

  const mine: { id: string }[] = await (prisma as any).device.findMany({
    where: { userId },
    orderBy: { lastSeenAt: 'desc' },
    select: { id: true },
  });
  if (mine.length > MAX_DEVICES_PER_USER) {
    await (prisma as any).device.deleteMany({
      where: {
        userId,
        id: { in: mine.slice(MAX_DEVICES_PER_USER).map(d => d.id) },
      },
    });
  }
  return {
    id: device.id,
    platform: device.platform,
    appVersion: device.appVersion ?? null,
    lastSeenAt: device.lastSeenAt,
  };
};

/** Removes only the caller's own token; idempotent (no row is not an error). */
const unregisterDevice = async (userId: string, token: string) => {
  await (prisma as any).device.deleteMany({ where: { token, userId } });
  return { unregistered: true };
};

/** Account deletion: drop every device of the user. */
const removeAllForUser = async (userId: string) => {
  await (prisma as any).device.deleteMany({ where: { userId } });
};

export const deviceService = {
  registerDevice,
  unregisterDevice,
  removeAllForUser,
};
