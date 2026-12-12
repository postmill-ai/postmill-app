import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { PublicCalendarShareController } from './public.calendar-share.controller';
import { PublicApiModule } from '../public.api.module';
import {
  PublicCalendarShareQueryDto,
  RequestCalendarShareChangesDto,
} from '@postmill-ai/nestjs-libraries/dtos/posts/calendar-share.dto';

const TTL_KEY = 'THROTTLER:TTLdefault';
const LIMIT_KEY = 'THROTTLER:LIMITdefault';

describe('PublicCalendarShareController', () => {
  let service: Record<string, ReturnType<typeof vi.fn>>;
  let controller: PublicCalendarShareController;

  beforeEach(() => {
    service = { getPublicCalendar: vi.fn(), reviewPost: vi.fn() };
    controller = new PublicCalendarShareController(service as any);
  });

  it('is registered as a public controller without session middleware', () => {
    const controllers = Reflect.getMetadata('controllers', PublicApiModule) as any[];
    expect(controllers).toContain(PublicCalendarShareController);
  });

  it('delegates token-scoped reads and review mutations', async () => {
    const query = { startDate: '2026-12-07', endDate: '2026-12-14' };
    await controller.getPublicCalendar('token', query);
    await controller.approve('token', 'reference', { name: 'Client' });
    await controller.requestChanges('token', 'reference', { name: 'Client', note: 'Revise' });
    expect(service.getPublicCalendar).toHaveBeenCalledWith('token', query.startDate, query.endDate);
    expect(service.reviewPost).toHaveBeenNthCalledWith(1, 'token', 'reference', 'approve', 'Client');
    expect(service.reviewPost).toHaveBeenNthCalledWith(2, 'token', 'reference', 'request-changes', 'Client', 'Revise');
  });

  it.each(['getPublicCalendar', 'approve', 'requestChanges'] as const)('sets no-store on %s', (method) => {
    expect(Reflect.getMetadata(HEADERS_METADATA, PublicCalendarShareController.prototype[method]))
      .toEqual([{ name: 'Cache-Control', value: 'private, no-store' }]);
  });

  it('limits public reads to 60/minute', () => {
    expect(Reflect.getMetadata(TTL_KEY, PublicCalendarShareController.prototype.getPublicCalendar)).toBe(60000);
    expect(Reflect.getMetadata(LIMIT_KEY, PublicCalendarShareController.prototype.getPublicCalendar)).toBe(60);
  });

  it.each(['approve', 'requestChanges'] as const)('limits %s to 10/minute', (method) => {
    expect(Reflect.getMetadata(TTL_KEY, PublicCalendarShareController.prototype[method])).toBe(60000);
    expect(Reflect.getMetadata(LIMIT_KEY, PublicCalendarShareController.prototype[method])).toBe(10);
  });

  it('rejects undeclared fields through the global DTO contract', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    await expect(pipe.transform(
      { name: 'Client', note: 'Revise', organizationId: 'other-org' },
      { type: 'body', metatype: RequestCalendarShareChangesDto },
    )).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform(
      { startDate: '2026-12-07', endDate: '2026-12-14', organizationId: 'other-org' },
      { type: 'query', metatype: PublicCalendarShareQueryDto },
    )).rejects.toBeInstanceOf(BadRequestException);
  });
});
