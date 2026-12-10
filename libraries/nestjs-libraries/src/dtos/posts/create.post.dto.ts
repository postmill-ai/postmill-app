import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsDefined,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MediaDto } from '@postmill-ai/nestjs-libraries/dtos/file/media.dto';
import { type AllProvidersSettings } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import { ProviderSettingsConstraint } from '@postmill-ai/nestjs-libraries/dtos/posts/provider.settings.constraint';
import { ValidContent } from '@postmill-ai/helpers/utils/valid.images';
import { sanitizePostContent } from '@postmill-ai/helpers/utils/sanitize.post.content';

@ValidatorConstraint({ name: 'integrationRequiredUnlessDraft', async: false })
export class IntegrationRequiredUnlessDraft implements ValidatorConstraintInterface {
  validate(posts: Post[], args: ValidationArguments) {
    const type = (args.object as CreatePostDto).type;
    return (
      type === 'draft' ||
      (Array.isArray(posts) && posts.every((post) => post?.integration?.id))
    );
  }

  defaultMessage() {
    return 'All posts must have an integration id';
  }
}

export class Integration {
  @ApiProperty({ description: 'The channel (integration) id to post to.' })
  @IsDefined()
  @IsString()
  id: string;
}

export class PostContent {
  @ApiProperty({ description: 'The text content for this part of the post.' })
  @IsDefined()
  @IsString()
  @Validate(ValidContent)
  @Transform(({ value }) => sanitizePostContent(value))
  content: string;

  @ApiPropertyOptional({ description: 'Client-side id for this content block.' })
  @IsOptional()
  @IsString()
  id: string;

  @ApiPropertyOptional({
    description:
      'Delay in minutes before this block (thread spacing). 0–1440 (max 24h).',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1440)
  delay: number;

  @ApiProperty({
    type: () => [MediaDto],
    description: 'Media (images/video) attached to this content block.',
  })
  @IsArray()
  @Type(() => MediaDto)
  @ValidateNested({ each: true })
  image: MediaDto[];
}

export class Post {
  @ApiPropertyOptional({ description: 'Post type override (e.g. "draft").' })
  // Needs a class-validator decorator or the global forbidNonWhitelisted pipe rejects it
  // ("property type should not exist") — which also defeats the draft settings-skip below.
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional({ type: () => Integration })
  @IsOptional()
  @Type(() => Integration)
  @ValidateNested()
  integration?: Integration;

  @ApiProperty({
    type: () => [PostContent],
    description: 'One or more content blocks (a thread is multiple blocks).',
  })
  @IsDefined()
  @ArrayMinSize(1)
  @IsArray()
  @Type(() => PostContent)
  @ValidateNested({ each: true })
  value: PostContent[];

  @ApiPropertyOptional({ description: 'Group id to tie sibling posts together.' })
  @IsOptional()
  @IsString()
  group: string;

  @ApiPropertyOptional({
    description: 'Per-provider settings (poll, first comment, etc.).',
  })
  @ValidateIf((o) => o.type !== 'draft')
  @Validate(ProviderSettingsConstraint)
  settings: AllProvidersSettings;
}

export class Tags {
  @ApiProperty({ description: 'Tag value/slug.' })
  @IsDefined()
  @IsString()
  value: string;

  @ApiProperty({ description: 'Human-readable tag label.' })
  @IsDefined()
  @IsString()
  label: string;
}

export class CreatePostDto {
  @ApiProperty({
    enum: ['draft', 'schedule', 'now', 'update'],
    description: 'What to do with the post.',
  })
  @IsDefined()
  @IsIn(['draft', 'schedule', 'now', 'update'])
  type: 'draft' | 'schedule' | 'now' | 'update';

  @ApiPropertyOptional({ description: 'Ordering hint among sibling posts.' })
  @IsOptional()
  @IsString()
  order?: string;

  @ApiPropertyOptional({
    description: 'Origin of the post (e.g. "API", "CLI").',
  })
  @IsOptional()
  @IsString()
  creationMethod?: string;

  @ApiPropertyOptional({ description: 'Campaign id to file this post under.' })
  @IsOptional()
  @IsString()
  campaignId?: string;

  @ApiPropertyOptional({ description: 'Brand profile id to apply.' })
  @IsOptional()
  @IsString()
  brandId?: string;

  @ApiProperty({ description: 'Whether to shorten links in the content.' })
  @IsDefined()
  @IsBoolean()
  shortLink: boolean;

  @ApiPropertyOptional({
    description: 'Repeat interval in whole days, if recurring. 0 means no repeat.',
    minimum: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  inter?: number;

  @ApiPropertyOptional({
    description: 'Publish date (ISO 8601). Optional only for drafts.',
    example: '2026-02-01T12:00:00.000Z',
  })
  @ValidateIf((o) => o.type !== 'draft' || o.date !== undefined)
  @IsDefined()
  @IsDateString()
  date?: string;

  @ApiProperty({ type: () => [Tags], description: 'Tags to attach.' })
  @IsArray()
  @IsDefined()
  @Type(() => Tags)
  @ValidateNested({ each: true })
  tags: Tags[];

  @ApiProperty({
    type: () => [Post],
    description: 'One post per target channel.',
  })
  @IsDefined()
  @Validate(IntegrationRequiredUnlessDraft)
  @Type(() => Post)
  @IsArray()
  @ValidateNested({ each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  posts: Post[];
}
