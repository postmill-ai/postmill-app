import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { RecordFileUsageDto } from './record.file-usage.dto';

const validate = (body: Record<string, unknown>) =>
  validateSync(plainToInstance(RecordFileUsageDto, body));

describe('RecordFileUsageDto', () => {
  it.each(['insert', 'replace', 'open_in_designer'])('accepts %s with a UUID action id', (action) => {
    expect(validate({ action, actionId: '123e4567-e89b-42d3-a456-426614174000' })).toHaveLength(0);
  });

  it('rejects unsupported actions and non-UUID action ids', () => {
    const errors = validate({ action: 'preview', actionId: 'not-a-uuid' });
    expect(errors.map((error) => error.property).sort()).toEqual(['action', 'actionId']);
  });
});
