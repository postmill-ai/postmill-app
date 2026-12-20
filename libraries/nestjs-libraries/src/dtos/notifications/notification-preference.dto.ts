import {
  ArrayMaxSize,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export type NotificationChannel = 'email' | 'push' | 'inApp';
export type NotificationCategory =
  | 'post_published'
  | 'post_failed'
  | 'channels'
  | 'comments'
  | 'budget'
  | 'media'
  | 'announcements'
  | 'streak'
  | 'agent'
  | 'analytics';

export const NOTIFICATION_CATEGORIES: NotificationCategory[] = [
  'post_published',
  'post_failed',
  'channels',
  'comments',
  'budget',
  'media',
  'announcements',
  'streak',
  'agent',
  'analytics',
];

export type DigestFrequency = 'instant' | 'daily' | 'weekly' | 'never';

// Presentation types offered by Settings → Broadcast. Kept as a runtime array so
// the DTO can validate against the same list the form renders.
export const BROADCAST_TYPES = ['info', 'warning', 'announcement'] as const;
export type BroadcastType = (typeof BROADCAST_TYPES)[number];

export interface ChannelToggles {
  email: boolean;
  push: boolean;
  inApp: boolean;
}

export class ChannelTogglesDto implements ChannelToggles {
  @IsBoolean()
  email!: boolean;

  @IsBoolean()
  push!: boolean;

  @IsBoolean()
  inApp!: boolean;
}

// Preference saves are patches, not snapshots: the client sends only the field
// the user just changed. Every channel toggle is optional so a request can carry
// a single changed channel without echoing the other two, which prevents a
// concurrent save from overwriting a field the user did not touch.
export class PartialChannelTogglesDto {
  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @IsOptional()
  @IsBoolean()
  push?: boolean;

  @IsOptional()
  @IsBoolean()
  inApp?: boolean;
}

// Every category is optional: a partial update (only the toggled category) and
// a stale/forward frontend (sending a different category set) both validate.
// Unknown keys are stripped by the route's whitelist pipe; the service only
// merges the keys it recognizes.
export class NotificationPreferenceCategoriesDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  post_published?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  post_failed?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  channels?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  comments?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  budget?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  media?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  announcements?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  streak?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  agent?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  analytics?: PartialChannelTogglesDto;
}

export class UpdateNotificationPreferenceDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => PartialChannelTogglesDto)
  masters?: PartialChannelTogglesDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => NotificationPreferenceCategoriesDto)
  categories?: NotificationPreferenceCategoriesDto;

  @IsOptional()
  @IsEnum(['instant', 'daily', 'weekly', 'never'])
  digestFrequency?: DigestFrequency;
}

export class RegisterPushTokenDto {
  @IsString()
  token!: string;

  @IsString()
  platform!: string;

  @IsOptional()
  @IsString()
  deviceName?: string;
}

export class BroadcastNotificationDto {
  @IsString()
  title!: string;

  @IsString()
  message!: string;

  // The form has always sent its presentation type; declaring it here keeps the
  // global whitelist pipe (forbidNonWhitelisted) from rejecting every submission.
  @IsOptional()
  @IsIn(BROADCAST_TYPES)
  type?: BroadcastType;

  @IsOptional()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(1000)
  targetUserIds?: string[];

  @IsOptional()
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  @ArrayMaxSize(1000)
  targetRoles?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ChannelTogglesDto)
  channels?: ChannelTogglesDto;
}
