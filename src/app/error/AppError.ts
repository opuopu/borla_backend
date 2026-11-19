class AppError extends Error {
  public statusCode: number;
  /** Optional machine-readable code (for example RESUME_LIMIT) returned as `code`. */
  public code?: string;
  /** Optional list returned as `reasons` (for example ACCOUNT_HAS_OPEN_ITEMS, MA-3u). */
  public reasons?: string[];

  constructor(statusCode: number, message: string, stack = '', code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;

    if (stack) {
      this.stack = stack;
    } else {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export default AppError;
