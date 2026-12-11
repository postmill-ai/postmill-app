import { IsNumber, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';

export class TelegramUpdatesQueryDto {
  @IsString()
  word: string;

  // Legacy: the connect dialog used to echo the bot's update cursor back as
  // `id`. The server now owns the cursor (see update-reader), but the field
  // stays optional so a tab left open across the deploy does not 400.
  @IsOptional()
  @IsNumber()
  @Transform(({ value }) => (value ? parseInt(value, 10) : undefined))
  id?: number;
}
