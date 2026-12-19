import { IsDefined, IsObject, IsString, MaxLength } from 'class-validator';

// Direct-connect channels (Bluesky & co.) and browser-extension channels
// (Skool) submit their account credentials here instead of putting them in the
// callback URL. The payload is keyed by the provider's declared field/cookie
// names; the field values themselves are validated server-side against the
// provider descriptor.
export class PrepareChannelCredentialsDto {
  @IsString()
  @IsDefined()
  @MaxLength(4096)
  state: string;

  @IsObject()
  @IsDefined()
  credentials: Record<string, unknown>;
}
