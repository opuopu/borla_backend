import httpStatus from 'http-status';
import jwt from 'jsonwebtoken';
import { JwtPayload } from 'jsonwebtoken';
import catchAsync from '../utils/catchAsync';
import AppError from '../error/AppError';
import config from '../config';
import { NextFunction, Request, Response } from 'express';
import prisma from '../shared/prisma';
import {
  SESSION_REVOKED,
  sessionVersionOf,
} from '../modules/auth/user.utils';

const auth = (...userRoles: string[]) => {
  return catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    const token = req?.headers?.authorization?.split(' ')[1];

    if (!token) {
      throw new AppError(httpStatus.UNAUTHORIZED, 'you are not authorized!');
    }

    let decode;
    try {
      decode = jwt.verify(
        token,
        config.jwt_access_secret as string,
      ) as JwtPayload;
    } catch (error) {
      console.error('Token verification failed:', (error as Error)?.name);
      throw new AppError(httpStatus.UNAUTHORIZED, 'unauthorized');
    }

    const { userId } = decode;
    // Only session access tokens carry a role. OTP, signup-verification and
    // reset tokens are signed with the same secret but have no role; they must
    // never work as access tokens.
    // A purpose token (password reset, MA-0u) is never a session either.
    if (!decode.role || decode.purpose) {
      throw new AppError(httpStatus.UNAUTHORIZED, 'unauthorized');
    }
    const isUserExist = await prisma.user.findFirst({
      where: {
        id: userId,
        isDeleted: false,
      },
      include: {
        verification: true,
      },
    });
    if (!isUserExist) {
      throw new AppError(httpStatus.NOT_FOUND, 'user not found');
    }
    // Use the role stored now, not the one in the token, so a demotion takes
    // effect on the next request instead of when the token expires.
    const role = isUserExist.role as string;
    if (userRoles && !userRoles.includes(role)) {
      throw new AppError(httpStatus.UNAUTHORIZED, 'You are not authorized');
    }

    if (isUserExist.status === 'blocked') {
      throw new AppError(httpStatus.UNAUTHORIZED, 'your account is blocked');
    }

    if (isUserExist.isDeleted) {
      throw new AppError(httpStatus.UNAUTHORIZED, 'your account is deleted');
    }

    // K15 (MA-0t): a rider not yet approved holds no session, whatever token
    // is presented (approval withdrawn, or a token issued before this check).
    if (role === 'rider' && isUserExist.riderVerified === false) {
      throw new AppError(
        httpStatus.UNAUTHORIZED,
        'your rider account is pending approval',
      );
    }

    if (!isUserExist.verification?.status) {
      throw new AppError(
        httpStatus.UNAUTHORIZED,
        'your account is not verified',
      );
    }
    // MA-3u: an access token from a session ended by a password change stops
    // working at once (tokens without `sv` predate MA-3u and simply expire).
    if (
      decode.sv !== undefined &&
      decode.sv !== sessionVersionOf(isUserExist.password)
    ) {
      throw new AppError(
        httpStatus.UNAUTHORIZED,
        'Your session has ended. Please sign in again.',
        '',
        SESSION_REVOKED,
      );
    }
    req.user = { ...decode, role };
    next();
  });
};
export default auth;
