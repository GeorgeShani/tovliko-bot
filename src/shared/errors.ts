export type AppErrorCode =
  'FORBIDDEN' | 'NOT_FOUND' | 'INVALID_STATE' | 'VALIDATION' | 'CONFLICT' | 'STALE';

/** Expected, user-presentable failure raised by application services. */
export class AppError extends Error {
  constructor(
    public readonly code: AppErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
