import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const CANCELLATION_REASONS = [
  'too_expensive',
  'not_using',
  'missing_features',
  'technical_issues',
  'switching_service',
  'other',
] as const;

export type CancellationReason = (typeof CANCELLATION_REASONS)[number];

export class CancellationFeedbackDto {
  @IsOptional()
  @IsIn(CANCELLATION_REASONS)
  reason?: CancellationReason;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  feedback?: string;
}
