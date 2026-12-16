import { describe, expect, it } from 'vitest';
import { EXCEPTION_FILTERS_METADATA } from '@nestjs/common/constants';
import { HeyGenController } from './heygen.controller';
import { MediaBudgetFilter } from './media-budget.filter';

describe('HeyGenController — budget refusal envelope (KAN-1635)', () => {
  it('attaches the shared media budget filter to the controller', () => {
    const filters =
      Reflect.getMetadata(EXCEPTION_FILTERS_METADATA, HeyGenController) ?? [];

    expect(filters).toContain(MediaBudgetFilter);
  });
});
