import { ApiProperty } from '@nestjs/swagger';

/** The persisted generated image returned by `POST /media/generate-image-with-prompt`. */
export class GeneratedImageFileDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  path: string;

  @ApiProperty()
  name: string;
}
