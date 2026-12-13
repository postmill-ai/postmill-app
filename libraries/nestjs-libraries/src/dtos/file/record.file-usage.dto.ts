import { IsIn, IsUUID } from 'class-validator';

export class RecordFileUsageDto {
  @IsIn(['insert', 'replace', 'open_in_designer'])
  action: 'insert' | 'replace' | 'open_in_designer';

  @IsUUID()
  actionId: string;
}
