import { Body, Controller, Get, Header, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { CalendarShareService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/calendar-share.service';
import {
  ApproveCalendarSharePostDto,
  PublicCalendarShareQueryDto,
  RequestCalendarShareChangesDto,
} from '@postmill-ai/nestjs-libraries/dtos/posts/calendar-share.dto';

@ApiTags('Public calendar sharing')
@Controller('/public/calendar-share')
export class PublicCalendarShareController {
  constructor(private readonly _shareService: CalendarShareService) {}

  @Get('/:token')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  getPublicCalendar(@Param('token') token: string, @Query() query: PublicCalendarShareQueryDto) {
    return this._shareService.getPublicCalendar(token, query.startDate, query.endDate);
  }

  @Post('/:token/posts/:reference/approve')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  approve(
    @Param('token') token: string,
    @Param('reference') reference: string,
    @Body() body: ApproveCalendarSharePostDto,
  ) {
    return this._shareService.reviewPost(token, reference, 'approve', body.name);
  }

  @Post('/:token/posts/:reference/request-changes')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  requestChanges(
    @Param('token') token: string,
    @Param('reference') reference: string,
    @Body() body: RequestCalendarShareChangesDto,
  ) {
    return this._shareService.reviewPost(token, reference, 'request-changes', body.name, body.note);
  }
}
