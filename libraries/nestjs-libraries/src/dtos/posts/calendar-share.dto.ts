import {
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { CalendarShareScope } from '@prisma/client';

export class CalendarShareTargetDto {
  @IsIn(['CAMPAIGN', 'BRAND', 'ALL'])
  scope!: CalendarShareScope;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  campaignId?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  brandId?: string;
}

export class UpdateCalendarShareDto extends CalendarShareTargetDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  approvalsEnabled?: boolean;

  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}

export class PublicCalendarShareQueryDto {
  @IsISO8601()
  startDate!: string;

  @IsISO8601()
  endDate!: string;
}

export class ApproveCalendarSharePostDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;
}

export class RequestCalendarShareChangesDto extends ApproveCalendarSharePostDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
