import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Min,
  ValidateNested,
} from 'class-validator';
import type { TimelineDesignTargetKind } from '../../media/timeline-job-context';

/**
 * Opt-in Designer timeline context for media generation/transform requests.
 *
 * The timeline sends this so the created AIMediaJob is owned by the open
 * design; the dashboard re-attach path then only resumes that design's jobs.
 * Requests without it (compact studios, API clients, legacy callers) create
 * unowned jobs that are never adopted by a timeline.
 */
export class TimelineDesignTargetDto {
  @IsIn(['clip', 'segment'])
  kind!: TimelineDesignTargetKind;

  @IsInt()
  @Min(0)
  outputIndex!: number;

  @IsString()
  @Length(1, 64)
  trackId!: string;

  @IsString()
  @Length(1, 64)
  clipId!: string;

  /** Fingerprint of the clip source the transform started from. */
  @IsOptional()
  @IsString()
  @Length(1, 128)
  sourceFingerprint?: string;

  /** Originating clip src (short values only) for readable target matching. */
  @IsOptional()
  @IsString()
  @Length(1, 2048)
  sourceSrc?: string;

  /** Originating clip fileId when present at request time. */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  sourceFileId?: string;
}

export class TimelineMediaContextDto {
  @IsOptional()
  @IsString()
  @Length(1, 64)
  designId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => TimelineDesignTargetDto)
  designTarget?: TimelineDesignTargetDto;
}
