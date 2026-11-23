import { randomInt } from 'crypto';

/** CD-109: sign-in and reset codes are 6 digits. */
export const OTP_DIGITS = 6;

/** Cryptographically random code with no leading zero (stored as a number). */
export const generateOtp = (digits: number = OTP_DIGITS) => {
  const min = 10 ** (digits - 1); // e.g. 100000 for 6 digits
  const max = 10 ** digits; // exclusive upper bound
  return randomInt(min, max).toString();
};
