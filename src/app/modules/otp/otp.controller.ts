import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { otpServices } from './otp.service';
import httpStatus from 'http-status';
import config from '../../config';
interface ResendOtpBody {
  email?: string;
  phoneNumber?: string;
}
const verifyOtp = catchAsync(async (req: Request, res: Response) => {
  const token = req?.headers?.token;

  const result = await otpServices.verifyOtp(
    token as string,
    req.body.otp,
    req,
  );
  // MA-0s: a sign-up verification that opens a session sets the same refresh
  // cookies as /auth/login.
  if ('refreshToken' in result) {
    const cookieOptions: any = {
      secure: false,
      httpOnly: true,
      maxAge: 31536000000,
    };
    if (config.NODE_ENV === 'production') {
      cookieOptions.sameSite = 'none';
    }
    res.cookie('refreshToken', result.refreshToken, cookieOptions);
    res.cookie('token', result.refreshToken, cookieOptions);
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'OTP verified successfully',
    data: result,
  });
});

const resendOtp = catchAsync(
  async (req: Request<any, any, ResendOtpBody>, res: Response) => {
    const result = await otpServices.resendOtp(req.body); // Pass entire object

    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'OTP sent successfully',
      data: result,
    });
  },
);

export const otpControllers = {
  verifyOtp,
  resendOtp,
};
