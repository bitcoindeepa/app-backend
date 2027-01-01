import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import type { Response } from 'express';

/** Our guards' and validation's refusals, as codes the dialog has words for */
const BY_CODE: Record<string, string> = { account_on_hold: 'user_suspended' };
const BY_STATUS: Record<number, string> = {
  400: 'invalid_request',
  // The session ended before they pressed Allow
  401: 'consent_token_not_found',
};

/**
 * CeyPass's elements read `{ error: <code> }`. The controller answers that
 * itself; this is for what never reaches it (guards, validation).
 */
@Catch(HttpException)
export class CeyPassDialogErrorFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const status = exception.getStatus();
    const answer = exception.getResponse();
    const body = (
      typeof answer === 'string' ? { message: answer } : answer
    ) as Record<string, unknown>;
    // Nest's own bodies have `error` too ("Bad Request"), next to statusCode
    const ours = typeof body.error === 'string' && !('statusCode' in body);
    const code = typeof body.code === 'string' ? body.code : undefined;
    const error = ours
      ? body.error
      : ((code && (BY_CODE[code] ?? code)) ?? BY_STATUS[status] ?? 'refused');
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(status)
      .json({ ...body, error });
  }
}
