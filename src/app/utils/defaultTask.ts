import config from '@app/config';
import HashPassword from '@app/shared/hashPassword';
import prisma from '@app/shared/prisma';

export async function defaultTask() {
  // P0-SEC-8: no default credentials. The first admin is created only when
  // ADMIN_MAIL and ADMIN_PASSWORD are set (was admin@email.com / same).
  const email = config?.admin_credentials?.email?.trim();
  const password = config?.admin_credentials?.password;
  const admin = email
    ? await prisma.user.findFirst({ where: { email } })
    : null;

  if (!email || !password) {
    console.warn(
      'ADMIN_MAIL / ADMIN_PASSWORD not set: skipping admin seed (no default credentials)',
    );
  } else if (!admin) {
    await prisma.user.create({
      data: {
        name: 'MD Admin',
        email,
        password: await HashPassword(password),
        role: 'admin',
        expireAt: null,
        verification: {
          create: {
            otp: 0,
            status: true,
          },
        },
      },
    });
  }

  const content = await prisma?.contents.findFirst({});
  if (!content) {
    await prisma.contents.create({
      data: {
        termsAndCondition: 'This is Terms and condition page',
        privacyPolicy: 'This is privacy policy page',
      },
    });
  }
}
