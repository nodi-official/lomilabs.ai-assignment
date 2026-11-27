import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { ConflictError, NotFoundError, ValidationError } from '@lomi/db';

/** Domain errors → HTTP. Everything is JSON: { statusCode, error, message, details? }. */
@Catch()
export class ErrorsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const send = (statusCode: number, error: string, message: string, details?: unknown) =>
      res.status(statusCode).json({ statusCode, error, message, ...(details ? { details } : {}) });

    if (exception instanceof NotFoundError) return void send(404, 'not_found', exception.message);
    if (exception instanceof ConflictError)
      return void send(409, exception.code, exception.message);
    if (exception instanceof ValidationError)
      return void send(422, 'invalid_value', exception.message);
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      const obj =
        typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      return void send(
        exception.getStatus(),
        HttpStatus[exception.getStatus()]?.toLowerCase() ?? 'error',
        String(obj.message ?? exception.message),
        obj.details,
      );
    }
    this.logger.error(exception instanceof Error ? exception.stack : String(exception));
    send(500, 'internal_error', 'internal error');
  }
}
