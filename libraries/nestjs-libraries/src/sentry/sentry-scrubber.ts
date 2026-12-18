// The scrubber is shared with the Next.js runtimes, so its implementation lives
// in `@postmill-ai/helpers`. This module keeps the NestJS import path stable.
export {
  scrubBreadcrumb,
  scrubEvent,
  scrubLog,
  scrubRequestBody,
  scrubUrl,
} from '@postmill-ai/helpers/sentry/scrubber';
