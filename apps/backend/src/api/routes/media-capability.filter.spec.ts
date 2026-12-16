import { describe, it, expect, vi } from 'vitest';
import { ArgumentsHost } from '@nestjs/common';
import { CapabilityNotAvailable } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { DefaultNotConfiguredError } from '@postmill-ai/nestjs-libraries/ai/defaults/ai-defaults.service';
import { MediaCapabilityFilter } from './media-capability.filter';

/**
 * The filter is how both the classic /media tool routes and POST /ai/media answer a
 * deliberate org-configuration refusal: 409 with the configuration message, never a
 * 5xx (the global SentryReportFilter captures anything >= 500 as an application error).
 */
describe('MediaCapabilityFilter', () => {
  const makeHost = () => {
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    return {
      res,
      host: {
        switchToHttp: () => ({ getResponse: () => res }),
      } as unknown as ArgumentsHost,
    };
  };

  it('answers a missing media capability as 409 with the configuration message', () => {
    const { res, host } = makeHost();
    const filter = new MediaCapabilityFilter();
    vi.spyOn((filter as any)._logger, 'warn').mockImplementation(() => {});

    filter.catch(
      new CapabilityNotAvailable('Image generation is not available', 'image'),
      host,
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Image generation is not available',
      category: 'image',
    });
  });

  it('answers a missing AI default (alt-text vision) as 409, not a 500', () => {
    const { res, host } = makeHost();
    const filter = new MediaCapabilityFilter();
    vi.spyOn((filter as any)._logger, 'warn').mockImplementation(() => {});

    filter.catch(new DefaultNotConfiguredError('vision'), host);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      error: 'No default configured for category: vision',
      category: 'vision',
    });
  });
});
