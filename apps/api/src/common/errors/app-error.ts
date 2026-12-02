import { HttpException, HttpStatus } from '@nestjs/common';

export interface FieldError {
  path: string;
  message: string;
}

/**
 * Domain error with a stable machine-readable `code` (clients branch on code, not message).
 * Messages must be safe to show to end users.
 */
export class AppError extends HttpException {
  constructor(
    public readonly code: string,
    message: string,
    status: HttpStatus = HttpStatus.BAD_REQUEST,
    public readonly fieldErrors?: FieldError[],
  ) {
    super({ code, message, fieldErrors }, status);
  }

  static unauthorized(code = 'UNAUTHENTICATED', message = 'Authentication required') {
    return new AppError(code, message, HttpStatus.UNAUTHORIZED);
  }

  static forbidden(
    code = 'FORBIDDEN',
    message = 'You do not have permission to perform this action',
  ) {
    return new AppError(code, message, HttpStatus.FORBIDDEN);
  }

  static notFound(code = 'NOT_FOUND', message = 'Resource not found') {
    return new AppError(code, message, HttpStatus.NOT_FOUND);
  }

  static conflict(code: string, message: string) {
    return new AppError(code, message, HttpStatus.CONFLICT);
  }

  static validation(fieldErrors: FieldError[], message = 'The request contains invalid fields') {
    return new AppError('VALIDATION_FAILED', message, HttpStatus.UNPROCESSABLE_ENTITY, fieldErrors);
  }
}
