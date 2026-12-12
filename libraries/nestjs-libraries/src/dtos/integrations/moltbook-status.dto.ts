import { IsString, MaxLength } from 'class-validator';

// The agent API key is a credential: it is sent in the request body (never a
// query string) so it cannot leak into access logs, browser history, or
// referrers while the connect modal polls for claim status.
export class MoltbookStatusDto {
  @IsString()
  @MaxLength(8192)
  apiKey: string;
}
