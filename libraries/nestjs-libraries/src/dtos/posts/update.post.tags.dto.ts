import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsDefined, ValidateNested } from 'class-validator';
import { Tags } from './create.post.dto';

export class UpdatePostTagsDto {
  @ApiProperty({ type: () => [Tags], description: 'Tags to attach to the post.' })
  @IsArray()
  @IsDefined()
  @Type(() => Tags)
  @ValidateNested({ each: true })
  tags: Tags[];
}
