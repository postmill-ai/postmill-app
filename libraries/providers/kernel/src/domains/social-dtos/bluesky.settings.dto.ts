import { Allow, IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

// Bluesky used to be a `None` provider (no settings keys allowed); the composer
// renders the ThreadFinisher UI for it, and the publish workflow appends the
// configured finisher as a standalone reply.
export class BlueskyDto {
  // Discriminator property kept by keepDiscriminatorProperty:true on the post settings
  // union; the service reads settings.__type. Allow it so forbidNonWhitelisted does not 400.
  @Allow()
  __type?: string;

  @IsOptional()
  @IsBoolean()
  active_thread_finisher?: boolean;

  @IsOptional()
  @IsString()
  // Bluesky posts cap at 300 chars (BlueskyProvider.maxLength); the finisher
  // posts as a standalone reply, so it gets the same cap.
  @MaxLength(300)
  thread_finisher?: string;
}
