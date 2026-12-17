import { IsDefined, IsString, Validate } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { ValidUrlImportExtension } from '@postmill-ai/helpers/utils/valid.url.path';
import { IsSafeWebhookUrl } from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';

export class UploadDto {
  @ApiProperty({
    description:
      'Public HTTPS URL of the file to import. Must not point to internal addresses.',
    example: 'https://example.com/image.png',
  })
  @IsString()
  @IsDefined()
  @Validate(ValidUrlImportExtension)
  @IsSafeWebhookUrl({
    message:
      'URL must be a public HTTPS URL and cannot point to internal network addresses',
  })
  url: string;
}
