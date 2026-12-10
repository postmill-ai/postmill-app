import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import { Response } from 'express';
import { APP_FILTER } from '@nestjs/core';
import { ToolCallError } from '@postmill-ai/nestjs-libraries/integrations/tool-call.error';

/**
 * Serializes a `ToolCallError` into the structured body the channel pickers
 * consume. Auth failures are a 409 (the channel must be reconnected); provider
 * and transport failures are a 502 so they are not mistaken for a bad request.
 */
@Catch(ToolCallError)
export class ToolCallErrorFilter implements ExceptionFilter {
  catch(exception: ToolCallError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const status = exception.reason === 'auth' ? 409 : 502;

    response.status(status).json({
      error: 'TOOL_CALL_FAILED',
      reason: exception.reason,
      message: exception.message,
      provider: exception.provider,
      retryable: exception.retryable,
      reconnect: exception.reconnect,
      ...(exception.providerCode ? { code: exception.providerCode } : {}),
    });
  }
}

export const TOOL_CALL_ERROR_FILTER = {
  provide: APP_FILTER,
  useClass: ToolCallErrorFilter,
};
