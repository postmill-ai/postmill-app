import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { BudgetExceeded } from '@postmill-ai/nestjs-libraries/ai/governance/errors';

// BudgetService throws a typed service error. Map it to the same 429 envelope
// the other AI surfaces use, so the Replicate Studio UI can tell a budget
// refusal (org_budget_exceeded / provider_budget_exceeded) from a failed run.
@Catch(BudgetExceeded)
export class ReplicateBudgetFilter implements ExceptionFilter {
  private readonly _logger = new Logger(ReplicateBudgetFilter.name);

  catch(exception: BudgetExceeded, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    this._logger.warn(
      `Replicate Studio budget refusal for org ${exception.organizationId ?? 'unknown'}: ${exception.message}`,
    );
    res.status(HttpStatus.TOO_MANY_REQUESTS).json({
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      error: 'BudgetExceeded',
      message: exception.message,
    });
  }
}
