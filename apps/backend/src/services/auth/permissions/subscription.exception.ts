import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
  getSubscriptionMessage,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { QuotaExceededException } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/quota.exception';

@Catch(SubscriptionException, QuotaExceededException)
export class SubscriptionExceptionFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const status = exception.getStatus();
    const error = exception.getResponse() as {
      section: Sections | string;
      action: AuthorizationActions;
      message?: string;
    };

    // The exception carries its own reason (see SubscriptionException). Older
    // shapes — and any bare { section, action } — still resolve through the
    // section map so the envelope never ships `message: undefined`.
    const message =
      typeof error.message === 'string' && error.message
        ? error.message
        : getSubscriptionMessage({ section: error.section as Sections });

    // Unified error envelope: { statusCode, error, message, ...context }.
    // `url` (the billing upsell link) is preserved as an extra context field.
    response.status(status).json({
      statusCode: status,
      error: 'Payment Required',
      message,
      url: process.env.FRONTEND_URL + '/billing',
    });
  }
}

