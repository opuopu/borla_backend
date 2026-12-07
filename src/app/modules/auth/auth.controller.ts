import catchAsync from '../../utils/catchAsync';
import { Request, Response } from 'express';
import { authServices, FORGOT_PASSWORD_MESSAGE } from './auth.service';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { disconnectUser } from '../../utils/socket';
import {
  clearRefreshCookies,
  readRefreshCookie,
  setRefreshCookies,
} from './auth.cookies';

// signup
const signup = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.signup(req.body);
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Signup successful! Please verify your OTP.',
    data: result,
  });
});

// login
const login = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.login(req.body, req);
  // P2-SEC-1: a 2FA challenge carries no tokens and sets no cookies.
  if ('twoFactorRequired' in result) {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Two-factor authentication required',
      data: result,
    });
  }
  // AP-15e: a temporary password gets a change step, no tokens and no cookies.
  if ('passwordChangeRequired' in result) {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Password change required',
      data: result,
    });
  }
  const { refreshToken } = result;
  setRefreshCookies(res, refreshToken);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Logged in successfully',
    data: result,
  });
});
// AP-15e: forced change of a temporary password; same response as a login.
const changeTemporaryPassword = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.changeTemporaryPassword(req.body, req);
  setRefreshCookies(res, result.refreshToken);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Password changed successfully',
    data: result,
  });
});

// P2-SEC-1: second step of a staff login; same response as a normal login.
const verifyTwoFactor = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.verifyTwoFactorLogin(req.body, req);
  setRefreshCookies(res, result.refreshToken);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Logged in successfully',
    data: result,
  });
});

const registerWithGoogle = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.registerWithGoogle(req.body, req);
  // P2-SEC-1 parity: a staff 2FA challenge carries no tokens or cookies.
  if ('twoFactorRequired' in result) {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Two-factor authentication required',
      data: result,
    });
  }
  const { refreshToken } = result;
  setRefreshCookies(res, refreshToken);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Google authentication successful',
    data: result,
  });
});

const registerWithApple = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.registerWithApple(req.body, req);
  // P2-SEC-1 parity: a staff 2FA challenge carries no tokens or cookies.
  if ('twoFactorRequired' in result) {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Two-factor authentication required',
      data: result,
    });
  }
  const { refreshToken } = result;
  setRefreshCookies(res, refreshToken);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Apple authentication successful',
    data: result,
  });
});

// change password
// MA-3u: other sessions end; this device gets a fresh pair (body + cookies,
// as /auth/login).
const changePassword = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.changePassword(
    req?.user?.userId,
    req.body,
    req,
    req?.user?.mfa === true,
  );
  setRefreshCookies(res, result.refreshToken);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Password changed successfully',
    data: result,
  });
});

// forgot password
const forgotPassword = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.forgotPassword(req?.body?.email);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: FORGOT_PASSWORD_MESSAGE,
    data: result,
  });
});

// reset password
const resetPassword = catchAsync(async (req: Request, res: Response) => {
  const result = await authServices.resetPassword(
    req?.headers?.token as string,
    req?.body,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Password reset successfully',
    data: result,
  });
});

// refresh token (SEC-FIX-11: rotates the refresh token on every call)
const refreshToken = catchAsync(async (req: Request, res: Response) => {
  // MA-0r: cookie (dashboard) first, then the JSON body (mobile app).
  const refreshToken: string | undefined =
    readRefreshCookie(req) || req.body?.refreshToken;
  const result = await authServices.refreshToken(refreshToken);
  // The old token is dead now, so the cookies must carry the new one. A grace
  // answer (second tab, no rotation) has no refreshToken and leaves them alone.
  if (result.refreshToken) {
    setRefreshCookies(res, result.refreshToken);
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Access token retrieved successfully',
    data: result,
  });
});

// logout (K23, P0-RT-1): clears the refresh cookies, ends the refresh-token
// family of this device (SEC-FIX-11) and closes the user's live sockets.
// Access tokens are stateless and stay valid until they expire.
const logout = catchAsync(async (req: Request, res: Response) => {
  const userId = String(req.user?.userId || '');
  await authServices.logout(
    userId,
    readRefreshCookie(req) || req.body?.refreshToken,
  );
  disconnectUser(userId, 'logout');
  clearRefreshCookies(res);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Logged out',
    data: null,
  });
});

export const authControllers = {
  logout,
  signup,
  login,
  changeTemporaryPassword,
  verifyTwoFactor,
  changePassword,
  forgotPassword,
  resetPassword,
  refreshToken,
  registerWithGoogle,
  registerWithApple,
};
