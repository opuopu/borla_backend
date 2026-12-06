import { phoneLookupValues } from '../../utils/phone';
import { Request } from 'express';
import {
  issueSession,
  sendHubtelSMS,
  signInBlock,
  toPublicUser,
} from '../auth/auth.service';
import AppError from '../../error/AppError';
import httpStatus from 'http-status';
import { status } from '../../../generated/prisma';
import { generateOtp } from '../../utils/otpGenerator';
import moment from 'moment';
import config from '../../config';
import jwt, { JwtPayload, Secret, SignOptions } from 'jsonwebtoken';
import path from 'path';
import { sendEmail } from '../../utils/mailSender';
import fs from 'fs';
import prisma from '../../shared/prisma';
import { PASSWORD_RESET_PURPOSE } from '../auth/user.utils';
import { reserveGhostAttempt } from './otp.ghostAttempts';

// SEC-FIX-1 (provisional): new codes allowed per account per window.
export const MAX_RESENDS_PER_WINDOW = 5;
export const RESEND_WINDOW_MS = 60 * 60 * 1000;

const resendOtp = async (payload: {
  email?: string | null;
  phoneNumber?: string | null;
}) => {
  if (!payload?.email?.trim() && !payload?.phoneNumber?.trim()) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Either email or phone number is required',
    );
  }

  try {
    const email = payload.email?.trim().toLowerCase();
    const phoneNumber = payload.phoneNumber?.trim();
    const user = await prisma.user.findFirst({
      where: {
        ...(email ? { email } : {}),
        // E2E-13: any spelling of the number finds the account.
        ...(phoneNumber
          ? { phoneNumber: { in: phoneLookupValues(phoneNumber) } }
          : {}),
      },
      include: { verification: true },
    });

    if (!user)
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'No account found for these contact details',
      );

    if (user?.status === status.blocked)
      throw new AppError(httpStatus.FORBIDDEN, 'This user has been blocked');

    if (user?.isDeleted)
      throw new AppError(httpStatus.FORBIDDEN, 'This user has been deleted');

    // SEC-FIX-1: resend only serves a pending flow: sign-up not yet verified
    // (status false) or a reset started by /auth/forgot-password (status stays
    // true, a code is outstanding: otp != 0, SEC-FIX-1b). A verified account
    // with no pending code is never touched: no new code, no un-verifying.
    // The answer has the same shape so it reveals nothing.
    if (user.verification?.status === true && !user.verification.otp) {
      return {
        token: jwt.sign(
          { email: user.email, userId: user.id },
          config.jwt_access_secret as Secret,
          { expiresIn: '3m' },
        ),
      };
    }

    // Per-account cap on new codes (in memory, per pod, like the IP limiter).
    if (
      !reserveGhostAttempt(
        `resend:${user.id}`,
        Date.now() + RESEND_WINDOW_MS,
        MAX_RESENDS_PER_WINDOW,
      )
    ) {
      throw new AppError(
        httpStatus.TOO_MANY_REQUESTS,
        'Too many code requests. Please try again later',
      );
    }

    const otp = generateOtp();
    const expiresAt = moment().utc().add(3, 'minute');

    // SEC-FIX-1: the failed-attempt counter and `status` are left alone on an
    // existing row, so resending never buys fresh guesses.
    const updateOtp = await prisma.verification.upsert({
      where: {
        userId: user.id,
      },
      update: {
        otp: Number(otp),
        expiredAt: expiresAt.toDate(),
      },

      create: {
        userId: user.id,
        otp: Number(otp),
        attempts: 0,
        expiredAt: expiresAt.toDate(),
        status: false,
      },
    });

    if (!updateOtp)
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Failed to resend OTP. Please try again later',
      );

    const jwtPayload = {
      email: user?.email,
      userId: user?.id,
    };
    const token = jwt.sign(jwtPayload, config.jwt_access_secret as Secret, {
      expiresIn: '3m',
    });

    const otpEmailPath = path.join(
      __dirname,
      '../../../../public/view/otp_mail.html',
    );

    if (payload.email && user.email)
      await sendEmail(
        user.email,
        'Your One Time OTP',
        fs
          .readFileSync(otpEmailPath, 'utf8')
          .replace('{{otp}}', otp)
          .replace('{{email}}', user.email),
      );

    if (payload.phoneNumber && user.phoneNumber)
      await sendHubtelSMS(
        user.phoneNumber,
        `Your Borla verification code is ${otp}.`,
      );
    return { token };
  } catch (error: any) {
    // If it's already an AppError, throw it as is
    if (error instanceof AppError) {
      throw error;
    }

    // Handle Prisma validation errors
    if (error.message?.includes('Invalid `prisma')) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Invalid email format or missing required fields',
      );
    }

    // Handle other unexpected errors
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Failed to resend OTP. Please try again later',
    );
  }
};

const OTP_MISMATCH_MESSAGE = 'OTP did not match';
const TOO_MANY_WRONG_CODES = 'Too many wrong codes. Please request a new OTP';

// Wrong codes allowed per issued OTP before it is voided (P0-SEC-4).
export const MAX_OTP_ATTEMPTS = 5;

// Life of the password-reset token and of the reset window it opens
// (MA-0t, MA-0u).
const RESET_WINDOW_MINUTES = 10;
const RESET_TOKEN_EXPIRES_IN = `${RESET_WINDOW_MINUTES}m`;

const verifyOtp = async (
  token: string,
  otp: string | number,
  req?: Request,
) => {
  if (!token)
    throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized');

  let decode: JwtPayload;

  try {
    decode = jwt.verify(
      token,
      config.jwt_access_secret as Secret,
    ) as JwtPayload;
  } catch (error: any) {
    console.error('JWT verification failed:', error?.name);
    if (error.name === 'TokenExpiredError') {
      throw new AppError(httpStatus.UNAUTHORIZED, 'Session has expired');
    }

    if (error.name === 'JsonWebTokenError') {
      throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid token');
    }

    throw new AppError(httpStatus.UNAUTHORIZED, 'Authentication failed');
  }

  const user = await prisma.user.findUnique({
    where: { id: decode.userId },
    include: { verification: true },
  });

  // K32: a token from /auth/forgot-password for an unknown email names no
  // user. No code ever succeeds; it answers like a wrong code and locks out
  // after MAX_OTP_ATTEMPTS exactly like a real account, so it reveals nothing.
  if (!user) {
    const expiresAtMs =
      typeof decode.exp === 'number' ? decode.exp * 1000 : Date.now();
    if (
      !reserveGhostAttempt(String(decode.userId), expiresAtMs, MAX_OTP_ATTEMPTS)
    ) {
      throw new AppError(httpStatus.TOO_MANY_REQUESTS, TOO_MANY_WRONG_CODES);
    }
    throw new AppError(httpStatus.BAD_REQUEST, OTP_MISMATCH_MESSAGE);
  }

  if (!user.verification) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Verification record not found');
  }

  // Check if user is already verified (for signup flow)
  if (user.verification.status === true && user.verification.otp === 0) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Your account is already verified',
    );
  }

  if (!user.verification?.expiredAt) {
    throw new AppError(httpStatus.BAD_REQUEST, 'OTP expiration date missing');
  }

  if (new Date() > user.verification.expiredAt) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'OTP has expired. Please resend it',
    );
  }

  // Count this attempt atomically before comparing, so parallel guesses
  // cannot exceed the limit. Documents from before P0-SEC-4 have no field.
  const { count } = await prisma.verification.updateMany({
    where: {
      userId: user.id,
      OR: [
        { attempts: { isSet: false } },
        { attempts: { lt: MAX_OTP_ATTEMPTS } },
      ],
    },
    data: { attempts: { increment: 1 } },
  });
  if (count === 0) {
    throw new AppError(httpStatus.TOO_MANY_REQUESTS, TOO_MANY_WRONG_CODES);
  }

  if (Number(otp) !== Number(user.verification.otp)) {
    throw new AppError(httpStatus.BAD_REQUEST, OTP_MISMATCH_MESSAGE);
  }

  // MA-0s: `expireAt` is set when the account is created and cleared by its
  // first successful verification, so a value here means sign-up verification
  // (a password-reset OTP on a verified account has none).
  const isSignupVerification = user.expireAt != null;
  const isReset = !isSignupVerification || !req;

  // Update verification record - mark status true, reset OTP. For a password
  // reset, `expiredAt` becomes the reset window: /auth/reset-password needs it
  // in the future and clears it, so each verified OTP allows one reset (MA-0u).
  const updateUser = await prisma.user.update({
    where: { id: user.id },
    omit: { password: true },
    data: {
      expireAt: null,
      verification: {
        update: {
          where: { userId: user.id },
          data: {
            otp: 0,
            expiredAt: isReset
              ? moment().add(RESET_WINDOW_MINUTES, 'minute').toDate()
              : null,
            status: true,
            attempts: 0,
          },
        },
      },
    },
  });

  const publicUser = toPublicUser(updateUser);
  // K15: an account /auth/login would refuse (rider awaiting approval,
  // blocked, deleted) never gets a role-bearing token here either.
  const block = signInBlock(updateUser);

  // MA-0t: the legacy `token` is kept because the Flutter app in the field
  // reads it (as its session after sign-up and as the `token` header of
  // /auth/reset-password). It now lasts as long as a login access token
  // (it was 30 days).
  const legacyToken = () =>
    jwt.sign(
      {
        email: updateUser.email,
        role: updateUser.role,
        userId: updateUser.id,
      },
      config.jwt_access_secret as Secret,
      { expiresIn: config.jwt_access_expires_in as SignOptions['expiresIn'] },
    );

  // Password reset (and any caller without a request): no session. Every
  // account, refused or not, gets the same role-less purpose token: auth()
  // refuses it and only /auth/reset-password accepts it (MA-0u). A refused
  // account can still finish the reset; `sessionCode` says why it cannot
  // sign in afterwards.
  if (isReset) {
    const resetToken = jwt.sign(
      {
        email: updateUser.email,
        userId: updateUser.id,
        purpose: PASSWORD_RESET_PURPOSE,
      },
      config.jwt_access_secret as Secret,
      { expiresIn: RESET_TOKEN_EXPIRES_IN as SignOptions['expiresIn'] },
    );
    return block
      ? { user: publicUser, token: resetToken, sessionCode: block.code }
      : { user: publicUser, token: resetToken };
  }

  // MA-0s: sign-up verification signs the account in exactly as /auth/login
  // would. A refused account gets no session and no token; `sessionCode`
  // says why.
  if (block) {
    return { user: publicUser, sessionCode: block.code };
  }
  const session = await issueSession(updateUser, req, false);
  return { ...session, token: legacyToken() };
};

export const otpServices = {
  verifyOtp,
  resendOtp,
};
