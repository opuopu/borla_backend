import { toPublicUploadPath } from '../../utils/filePathSanitizer';
import { describeError, maskPhone, summariseProviderPayload } from '../../utils/safeLog';
import {
  IChangePassword,
  IJwtPayload,
  ILogin,
  IResetPassword,
  IAppleAuth,
  IGoogleAuth,
  ISignup,
} from './auth.interface';
import {
  SOCIAL_AUTH_CODES,
  VerifiedSocialIdentity,
  verifyAppleIdentityToken,
  verifyGoogleIdToken,
} from './socialAuth.verify';
import prisma from 'app/shared/prisma';
import AppError from 'app/error/AppError';
import httpStatus from 'http-status';
import {
  createToken,
  isPasswordMatched,
  PASSWORD_RESET_PURPOSE,
  SESSION_REVOKED,
  sessionVersionOf,
  verifyToken,
} from './user.utils';
import { twoFactorServices } from './twofactor.service';
import { ADMIN_ROLES } from '../users/user.constants';
import config from 'app/config';
import { Request } from 'express';
import UAParser from 'ua-parser-js';
import bcrypt from 'bcrypt';
import { generateOtp } from 'app/utils/otpGenerator';
import moment from 'moment';
import path from 'path';
import { sendEmail } from 'app/utils/mailSender';
import fs from 'fs';
import axios from 'axios';
import { notificationService } from '../notifications/notification.service';
import { generateUniqueReferralCode } from 'app/utils/referralCode';
import { safetyToolkitServices } from '../safetyToolkit/safetyToolkit.service';

const HUBTEL_DELIVERY_STATUS_DELAY_MS = 30_000;

const logHubtelSMSDeliveryStatus = async (
  messageId: string,
  phoneNumber: string,
) => {
  const clientId = config.HUBTEL_CLIENT_ID;
  const clientSecret = config.HUBTEL_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error(
      `Hubtel SMS delivery status skipped for ${messageId}: credentials not found`,
    );
    return;
  }

  try {
    const response = await axios.get(
      `https://sms.hubtel.com/v1/messages/${encodeURIComponent(messageId)}`,
      {
        auth: {
          username: clientId,
          password: clientSecret,
        },
      },
    );
    const delivery = response.data?.data || response.data;

    console.log('Hubtel SMS delivery status:', {
      messageId,
      to: maskPhone(delivery?.to || phoneNumber),
      status: delivery?.status,
      networkId: delivery?.networkId,
      statusDescription:
        delivery?.statusDescription || response.data?.message || null,
      updateTime: delivery?.updateTime || null,
    });
  } catch (error: any) {
    console.error('Hubtel SMS delivery status error:', {
      messageId,
      to: maskPhone(phoneNumber),
      error: describeError(error),
    });
  }
};

// New Hubtel SMS Function
export const sendHubtelSMS = async (phoneNumber: string, message: string) => {
  try {
    const clientId = config.HUBTEL_CLIENT_ID;
    const clientSecret = config.HUBTEL_CLIENT_SECRET;
    const senderId = config.HUBTEL_SENDER_ID;

    if (!clientId || !clientSecret || !senderId) {
      throw new Error('Hubtel credentials not found');
    }

    // Using the V1 Quick-Send URL format
    const url = `https://sms.hubtel.com/v1/messages/send`;

    const response = await axios.get(url, {
      params: {
        clientid: clientId,
        clientsecret: clientSecret,
        from: senderId,
        to: phoneNumber,
        content: message,
      },
    });
    console.log('Hubtel SMS response:', summariseProviderPayload(response.data));

    const messageId =
      response.data?.messageId || response.data?.data?.messageId;
    if (messageId) {
      const deliveryStatusTimer = setTimeout(() => {
        void logHubtelSMSDeliveryStatus(messageId, phoneNumber);
      }, HUBTEL_DELIVERY_STATUS_DELAY_MS);
      deliveryStatusTimer.unref();
    }

    // Handle the "Payment Required" status in  logs
    if (response.data.status === 12) {
      console.error(
        'HUBTEL ALERT: SMS failed. Status 12 - Insufficient Balance.',
      );
      return { success: false, error: 'Payment required on Hubtel account' };
    }

    return { success: true, data: response.data };
  } catch (error: any) {
    console.error('Hubtel SMS Error:', describeError(error));
    return { success: false, error: error.message };
  }
};

const signup = async (payload: ISignup) => {
  payload.email = payload.email?.trim().toLowerCase() || undefined;
  payload.phoneNumber = payload.phoneNumber?.trim() || undefined;
  if (!payload.email && !payload.phoneNumber)
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Either email or phone number is required',
    );

  // Check if passwords match
  if (payload.password !== payload.confirmPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Password and confirm password do not match',
    );
  }

  // Check if user already exists by email or phoneNumber
  const matchingUsers = await prisma.user.findMany({
    where: {
      OR: [
        ...(payload.email ? [{ email: payload.email }] : []),
        ...(payload.phoneNumber ? [{ phoneNumber: payload.phoneNumber }] : []),
      ],
    },
    include: {
      verification: true,
      referralProfile: true,
    },
  });

  if (matchingUsers.length > 1)
    throw new AppError(
      httpStatus.CONFLICT,
      'Email and phone number belong to different accounts',
    );
  const existingUser = matchingUsers[0];
  if (
    existingUser &&
    (existingUser.isDeleted || existingUser.status === 'blocked')
  )
    throw new AppError(httpStatus.FORBIDDEN, 'This account is unavailable');
  if (existingUser && existingUser.verification?.status) {
    if (payload.email && existingUser.email === payload.email) {
      throw new AppError(
        httpStatus.CONFLICT,
        'User with this email already exists',
      );
    }
    if (
      payload.phoneNumber &&
      existingUser.phoneNumber === payload.phoneNumber
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'User with this phone number already exists',
      );
    }
  }

  const submittedReferralCode = payload.referralCode?.trim().toUpperCase();
  let referredById = existingUser?.referredById || undefined;

  if (submittedReferralCode) {
    const referralProfile = await prisma.referralProfile.findUnique({
      where: { code: submittedReferralCode },
      select: {
        user: {
          select: {
            id: true,
            isDeleted: true,
            status: true,
          },
        },
      },
    });

    const referrer = referralProfile?.user;

    if (!referrer || referrer.isDeleted || referrer.status !== 'active') {
      throw new AppError(httpStatus.BAD_REQUEST, 'Invalid referral code');
    }

    if (existingUser?.id === referrer.id) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'You cannot use your own referral code',
      );
    }

    if (
      existingUser?.referredById &&
      existingUser.referredById !== referrer.id
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Referral attribution cannot be changed',
      );
    }

    referredById = referrer.id;
  }

  const userReferralCode =
    existingUser?.referralProfile?.code || (await generateUniqueReferralCode());

  // Hash password
  const hashedPassword = await bcrypt.hash(
    payload.password,
    Number(config.bcrypt_salt_rounds),
  );

  // Generate OTP
  const otp = generateOtp(4);
  const currentTime = new Date();
  const expiresAt = moment(currentTime).add(3, 'minutes');

  let user;

  // Determine role (default to 'user' if not provided)
  const userRole = payload.role || 'user';

  const riderDocuments =
    userRole === 'rider'
      ? [
          ...(payload.ghanaCardId || []).map(document => ({
            document,
            type: 'idCard' as const,
            status: 'pending' as const,
          })),
          ...(payload.tricycleLicense || []).map(document => ({
            document: toPublicUploadPath(document),
            type: 'tricycleLicense' as const,
            status: 'pending' as const,
          })),
          ...(payload.sanitationPermit || []).map(document => ({
            document: toPublicUploadPath(document),
            type: 'sanitationPermit' as const,
            status: 'pending' as const,
          })),
        ]
      : [];

  // MA-0s: a rider who agreed to the toolkit before the form has it recorded
  // with the account. An earlier acceptance is never overwritten.
  const toolkitAcceptance =
    userRole === 'rider' &&
    payload.safetyToolkitAccepted === true &&
    !existingUser?.safetyToolkitAcceptedAt
      ? await safetyToolkitServices.buildAcceptance()
      : {};

  // If user exists but not verified, update the user
  if (existingUser) {
    user = await prisma.user.update({
      where: { id: existingUser.id },
      data: {
        name: payload.name,
        email: payload.email,
        phoneNumber: payload.phoneNumber,
        referredById,
        referralProfile: existingUser.referralProfile
          ? undefined
          : { create: { code: userReferralCode } },
        role: userRole,
        location: payload.location || null,
        locationName: payload.locationName || null,
        dateOfBirth: payload.dateOfBirth ? new Date(payload.dateOfBirth) : null,
        ghanaCardId: payload.ghanaCardId || [],
        tricycleLicense:
          userRole === 'rider'
            ? (payload.tricycleLicense || []).map(toPublicUploadPath)
            : [],
        sanitationPermit:
          userRole === 'rider'
            ? (payload.sanitationPermit || []).map(toPublicUploadPath)
            : [],
        wasteCapacity: userRole === 'rider' ? payload.wasteCapacity : null,
        riderVerified: userRole === 'rider' ? false : true, // Riders need admin approval
        ...toolkitAcceptance,
        password: hashedPassword,
        verification: {
          update: {
            otp: Number(otp),
            attempts: 0,
            expiredAt: expiresAt.toDate(),
            status: false,
          },
        },
        documents: riderDocuments.length
          ? { create: riderDocuments }
          : undefined,
      },
      include: {
        verification: true,
        referralProfile: true,
      },
    });
  } else {
    // Create new user
    user = await prisma.user.create({
      data: {
        name: payload.name,
        email: payload.email,
        phoneNumber: payload.phoneNumber,
        referredById,
        referralProfile: { create: { code: userReferralCode } },
        role: userRole,
        location: payload.location || null,
        locationName: payload.locationName || null,
        dateOfBirth: payload.dateOfBirth ? new Date(payload.dateOfBirth) : null,
        ghanaCardId: payload.ghanaCardId || [],
        tricycleLicense:
          userRole === 'rider'
            ? (payload.tricycleLicense || []).map(toPublicUploadPath)
            : [],
        sanitationPermit:
          userRole === 'rider'
            ? (payload.sanitationPermit || []).map(toPublicUploadPath)
            : [],
        wasteCapacity: userRole === 'rider' ? payload.wasteCapacity : null,
        riderVerified: userRole === 'rider' ? false : true, // Riders need admin approval
        ...toolkitAcceptance,
        password: hashedPassword,
        verification: {
          create: {
            otp: Number(otp),
            attempts: 0,
            expiredAt: expiresAt.toDate(),
            status: false,
          },
        },
        documents: riderDocuments.length
          ? { create: riderDocuments }
          : undefined,
      },
      include: {
        verification: true,
        referralProfile: true,
      },
    });
  }

  // Send OTP to email
  const otpEmailPath = path.join(
    __dirname,
    '../../../../public/view/signup_otp_mail.html',
  );

  if (payload.email)
    await sendEmail(
      payload.email,
      'Verify your account - Borla',
      fs
        .readFileSync(otpEmailPath, 'utf8')
        .replace('{{otp}}', otp)
        .replace('{{email}}', payload.email!)
        .replace('{{name}}', user.name),
    );

  // Create verification token
  const jwtPayload = {
    email: user.email,
    userId: user.id,
  };

  const verificationToken = createToken(
    jwtPayload,
    config.jwt_access_secret as string,
    '15m',
  );

  // 2. INTEGRATION: Send the SMS with the token/OTP
  const smsMessage = `Your Borla verification code is ${otp}. Use this token to verify your phone number:`;

  try {
    if (payload.phoneNumber)
      await sendHubtelSMS(payload.phoneNumber, smsMessage);
  } catch (err) {
    console.error('Failed to send Hubtel SMS:', describeError(err));
  }

  if (userRole === 'rider') {
    try {
      await notificationService.notifyRiderSignup({
        userId: user.id,
        name: user.name,
      });
    } catch (error) {
      console.error('Failed to emit rider signup notifications:', error);
    }
  }

  return {
    email: user.email,
    phoneNumber: user.phoneNumber,
    name: user.name,
    referralCode: user.referralProfile?.code,
    verificationToken,
    message: 'Please verify the OTP to complete signup.',
  };
};

// MA-0s: machine-readable codes for a refused sign-in (returned as `code`).
export const SIGN_IN_CODES = {
  deleted: 'ACCOUNT_DELETED',
  blocked: 'ACCOUNT_BLOCKED',
  // A rider not yet approved by an admin.
  riderPending: 'ACCOUNT_NOT_VERIFIED',
  // Signed up but the OTP was never confirmed.
  otpPending: 'OTP_NOT_VERIFIED',
} as const;

type SignInSubject = {
  isDeleted?: boolean | null;
  status?: string | null;
  role?: string | null;
  riderVerified?: boolean | null;
};

// Why this account may not hold a session, or null when it may.
export const signInBlock = (
  user: SignInSubject,
): { code: string; message: string } | null => {
  if (user.isDeleted) {
    return { code: SIGN_IN_CODES.deleted, message: 'This user is deleted' };
  }
  if (user.status === 'blocked') {
    return {
      code: SIGN_IN_CODES.blocked,
      message: 'Your account is blocked. Please contact support.',
    };
  }
  if (user.role === 'rider' && !user.riderVerified) {
    return {
      code: SIGN_IN_CODES.riderPending,
      message:
        'Your rider account is pending admin approval. Please wait for verification.',
    };
  }
  return null;
};

// K15 (P0-SEC-6): every way of getting a token (password login, refresh,
// Google, Apple, sign-up OTP) refuses deleted and blocked accounts and riders
// not yet approved by an admin.
const assertCanSignIn = (user: SignInSubject) => {
  const block = signInBlock(user);
  if (block) {
    throw new AppError(httpStatus.FORBIDDEN, block.message, '', block.code);
  }
};

// The one sanitiser for a user row sent to a client by auth and OTP endpoints
// (MA-0t). It drops the password hash and any 2FA record, and cuts the
// verification record down to its status (no OTP, expiry or attempt count).
type PrivateUserKey = 'password' | 'twoFactor' | 'verification';
export const toPublicUser = <T extends object>(
  user: T,
): Omit<T, PrivateUserKey> & { verification?: { status: boolean } } => {
  const { password, twoFactor, verification, ...rest } = user as T & {
    password?: unknown;
    twoFactor?: unknown;
    verification?: { status?: boolean | null } | null;
  };
  void password;
  void twoFactor;
  return {
    ...(rest as Omit<T, PrivateUserKey>),
    ...(verification ? { verification: { status: !!verification.status } } : {}),
  };
};

const login = async (payload: ILogin, req: Request) => {
  // Trim input
  if (payload.phoneNumber) {
    payload.phoneNumber = payload.phoneNumber.trim();
  }
  if (payload.email) {
    payload.email = payload.email.trim().toLowerCase();
  }

  if (!payload.email && !payload.phoneNumber)
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Either email or phone number is required',
    );
  // Build where condition - support email or phoneNumber
  const whereCondition: any = {};
  if (payload.email) {
    whereCondition.email = payload.email;
  }
  if (payload.phoneNumber) {
    whereCondition.phoneNumber = payload.phoneNumber;
  }

  const user = await prisma.user.findFirst({
    where: whereCondition,
    include: {
      verification: {
        select: {
          status: true,
        },
      },
    },
  });
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user?.isDeleted) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This user is deleted',
      '',
      SIGN_IN_CODES.deleted,
    );
  }

  //   if (user?.registerWith !== REGISTER_WITH.credentials) {
  //     throw new AppError(
  //       httpStatus.BAD_REQUEST,
  //       `This account is registered with ${user.registerWith}, so you should try logging in using that method.`,
  //     );
  //   }

  if (!(await isPasswordMatched(payload.password, user.password as string))) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Password does not match');
  }

  if (!user?.verification?.status) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'User account is not verified',
      '',
      SIGN_IN_CODES.otpPending,
    );
  }

  assertCanSignIn(user);

  // P2-SEC-1: a staff user with 2FA on gets a challenge, not tokens.
  if (
    (ADMIN_ROLES as string[]).includes(user.role as string) &&
    (await twoFactorServices.isEnabled(user.id))
  ) {
    return {
      twoFactorRequired: true as const,
      challengeToken: await twoFactorServices.issueChallenge(user.id),
    };
  }

  return issueSession(user, req, false);
};

// Creates the tokens and records the device. `mfa` marks a session that passed
// 2FA; the claim is kept on the refresh token and on every renewed access token.
export const issueSession = async (
  user: { id: string; role: string } & { password?: unknown },
  req: Request,
  mfa: boolean,
) => {
  // MA-3u: `sv` ties the session to the current password (callers that omit
  // the hash, such as OTP sign-up, get it read here).
  const passwordHash =
    'password' in user
      ? (user.password as string | null | undefined)
      : (
          await prisma.user.findUnique({
            where: { id: user.id },
            select: { password: true },
          })
        )?.password;
  const jwtPayload: { userId: string; role: string; sv: string; mfa?: true } = {
    userId: user?.id?.toString() as string,
    role: user?.role,
    sv: sessionVersionOf(passwordHash),
    ...(mfa ? { mfa: true as const } : {}),
  };

  const accessToken = createToken(
    jwtPayload,
    config.jwt_access_secret as string,
    config.jwt_access_expires_in as string,
  );

  const refreshToken = createToken(
    jwtPayload,
    config.jwt_refresh_secret as string,
    config.jwt_refresh_expires_in as string,
  );

  const ip =
    req.headers['x-forwarded-for']?.toString().split(',')[0] ||
    req.socket.remoteAddress ||
    '';

  const userAgent = req.headers['user-agent'] || '';
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  //@ts-ignore
  const parser = new UAParser(userAgent);
  const result = parser.getResult();

  await prisma.user.update({
    where: { id: user.id },
    data: {
      deviceHistory: {
        create: {
          ip,
          browser: result.browser.name,
          os: result.os.name,
          device: result.device.model || 'Desktop',
        },
      },
    },
    include: {
      deviceHistory: true,
    },
  });

  return {
    user: toPublicUser(user),
    accessToken,
    refreshToken,
  };
};

// P2-SEC-1: second step of a staff login (challenge from the password step).
const verifyTwoFactorLogin = async (
  payload: { challengeToken: string; code?: string; recoveryCode?: string },
  req: Request,
) => {
  const userId = await twoFactorServices.verifyChallenge(
    payload.challengeToken,
    { code: payload.code, recoveryCode: payload.recoveryCode },
    req.ip ?? null,
  );
  const user = await prisma.user.findFirst({
    where: { id: userId },
    include: { verification: { select: { status: true } } },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  assertCanSignIn(user);
  return issueSession(user, req, true);
};

// MA-3u: a new password ends every other session (their refresh tokens carry
// the old `sv`) and this device gets a fresh token pair.
const changePassword = async (
  id: string,
  payload: IChangePassword,
  req: Request,
  hadMfa = false,
) => {
  const user = await prisma.user.findUnique({
    where: { id },
  });
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (!(await isPasswordMatched(payload?.oldPassword, user.password))) {
    throw new AppError(httpStatus.FORBIDDEN, 'Old password does not match');
  }
  if (payload?.newPassword !== payload?.confirmPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'New password and confirm password do not match',
    );
  }

  const hashedPassword = await bcrypt.hash(
    payload?.newPassword,
    Number(config.bcrypt_salt_rounds),
  );

  const result = await prisma.user.update({
    where: { id },
    data: {
      password: hashedPassword,
    },
  });

  // P2-SEC-1: the 2FA claim carries over only while 2FA is still on.
  const keepMfa = hadMfa && (await twoFactorServices.isEnabled(id));
  return issueSession(result, req, keepMfa);
};

const forgotPassword = async (email: string) => {
  const user = await prisma.user.findFirst({
    where: { email },
  });
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user?.isDeleted) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  const jwtPayload = {
    email: email,
    userId: user?.id,
  };

  const token = createToken(
    jwtPayload,
    config.jwt_access_secret as string,
    '3m',
  );

  const currentTime = new Date();
  const otp = generateOtp(4);
  const expiresAt = moment(currentTime).add(3, 'minute');


  await prisma.user.update({
    where: { id: user.id },
    data: {
      verification: {
        update: {
          otp: Number(otp),
          attempts: 0,
          expiredAt: expiresAt.toDate(),
          status: false,
        },
      },
    },
  });

  const otpEmailPath = path.join(
    __dirname,
    '../../../../public/view/forgot_pass_mail.html',
  );

  await sendEmail(
    email,
    'Your reset password OTP is',
    fs
      .readFileSync(otpEmailPath, 'utf8')
      .replace('{{otp}}', otp)
      .replace('{{email}}', email),
  );
  return { email, token };
};

const resetPassword = async (token: string, payload: IResetPassword) => {
  let decode;
  try {
    decode = verifyToken(token, config.jwt_access_secret as string);
  } catch (err: any) {
    console.log(err);
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'Session has expired. Please try again',
    );
  }
  // MA-0u: only the token verify-otp issues for a reset is accepted; a login
  // access token, an OTP token or a sign-up token is not.
  if (decode?.purpose !== PASSWORD_RESET_PURPOSE || !decode?.userId) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'Session has expired. Please try again',
    );
  }

  const user = await prisma.user.findUnique({
    where: { id: decode.userId },
    include: {
      verification: {
        select: {
          status: true,
          expiredAt: true,
        },
      },
    },
  });

  if (!user || user.isDeleted) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (!user?.verification?.status) {
    throw new AppError(httpStatus.FORBIDDEN, 'OTP is not verified yet');
  }

  if (payload?.newPassword !== payload?.confirmPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'New password and confirm password do not match',
    );
  }

  // MA-0u: consume the reset window atomically (verify-otp opened it), so a
  // token works for one reset only, even under parallel requests.
  const { count } = await prisma.verification.updateMany({
    where: {
      userId: user.id,
      status: true,
      expiredAt: { gt: new Date() },
    },
    data: { expiredAt: null },
  });
  if (count === 0) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'Session has expired. Please try again',
    );
  }

  const hashedPassword = await bcrypt.hash(
    payload?.newPassword,
    Number(config.bcrypt_salt_rounds),
  );

  const result = await prisma.user.update({
    where: { id: decode?.userId },
    data: {
      password: hashedPassword,
      verification: {
        update: {
          otp: 0,
          expiredAt: null,
          status: true,
        },
      },
    },
  });

  return toPublicUser(result);
};

const refreshToken = async (token: string | undefined) => {
  // A missing, malformed, wrongly signed or expired token is a 401 (it used to
  // surface as a 500, which a client cannot tell from a server fault).
  let decoded;
  try {
    if (!token) throw new Error('missing');
    decoded = verifyToken(token, config.jwt_refresh_secret as string);
  } catch {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid or expired refresh token');
  }
  const { userId } = decoded;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      verification: {
        select: {
          status: true,
        },
      },
    },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }
  // A blocked user or a rider whose approval was withdrawn cannot renew.
  assertCanSignIn(user);
  // MA-3u: a password change or reset ended this session. Tokens issued
  // before MA-3u carry no `sv` and are refused too (one sign-in again).
  if (decoded.sv !== sessionVersionOf(user.password)) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'Your session has ended. Please sign in again.',
      '',
      SESSION_REVOKED,
    );
  }

  // P2-SEC-1: the 2FA claim survives a refresh only while 2FA is still on
  // (a reset by the System Administrator ends it at the next refresh).
  const keepMfa =
    decoded.mfa === true && (await twoFactorServices.isEnabled(user.id));
  const jwtPayload: IJwtPayload & { sv: string; mfa?: true } = {
    userId: user?.id?.toString() as string,
    role: user.role,
    sv: decoded.sv as string,
    ...(keepMfa ? { mfa: true as const } : {}),
  };

  const accessToken = createToken(
    jwtPayload,
    config.jwt_access_secret as string,
    config.jwt_access_expires_in as string,
  );

  return {
    accessToken,
  };
};

// MA-3d: Google/Apple sign-in. The identity (email) comes only from the
// provider token verified in socialAuth.verify.ts, and the account then passes
// the same guards as password login (OTP done, not deleted/blocked, rider
// approved, staff 2FA challenge).
const socialSignIn = async (
  identity: VerifiedSocialIdentity,
  payload: { role?: 'user' | 'rider'; name?: string },
  req: Request,
) => {
  let user = await prisma.user.findFirst({
    where: { email: identity.email },
    include: { verification: { select: { status: true } } },
  });

  if (!user) {
    // Provisional (MA-3d): a rider must register with the KYC form; social
    // sign-in only creates customer accounts.
    if (payload.role === 'rider') {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'Please register as a rider with the sign-up form first.',
        '',
        SOCIAL_AUTH_CODES.riderSignupRequired,
      );
    }
    const referralCode = await generateUniqueReferralCode();
    const name =
      identity.name?.trim() ||
      payload.name?.trim() ||
      identity.email.split('@')[0];
    user = await prisma.user.create({
      data: {
        name,
        email: identity.email,
        profilePicture: identity.picture,
        referralProfile: { create: { code: referralCode } },
        role: 'user',
        password: null,
        verification: {
          create: {
            otp: 0,
            expiredAt: null,
            status: true, // the provider verified the email
          },
        },
      },
      include: { verification: { select: { status: true } } },
    });
  }

  if (user.isDeleted) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This user is deleted',
      '',
      SIGN_IN_CODES.deleted,
    );
  }
  if (!user.verification?.status) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'User account is not verified',
      '',
      SIGN_IN_CODES.otpPending,
    );
  }
  assertCanSignIn(user);

  if (
    (ADMIN_ROLES as string[]).includes(user.role as string) &&
    (await twoFactorServices.isEnabled(user.id))
  ) {
    return {
      twoFactorRequired: true as const,
      challengeToken: await twoFactorServices.issueChallenge(user.id),
    };
  }

  return issueSession(user, req, false);
};

const registerWithGoogle = async (payload: IGoogleAuth, req: Request) => {
  const identity = await verifyGoogleIdToken(payload.idToken);
  return socialSignIn(identity, payload, req);
};

const registerWithApple = async (payload: IAppleAuth, req: Request) => {
  const identity = await verifyAppleIdentityToken(
    payload.identityToken,
    payload.nonce,
  );
  return socialSignIn(identity, payload, req);
};

export const authServices = {
  signup,
  login,
  verifyTwoFactorLogin,
  changePassword,
  forgotPassword,
  resetPassword,
  refreshToken,
  registerWithGoogle,
  registerWithApple,
};
