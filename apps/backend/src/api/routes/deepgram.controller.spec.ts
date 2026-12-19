import { describe, it, expect } from 'vitest';
import { EXCEPTION_FILTERS_METADATA } from '@nestjs/common/constants';
import { DeepgramController } from './deepgram.controller';
import { MediaBudgetFilter } from './media-budget.filter';

// KAN-1634: a budget refusal from DeepgramService must answer with the same 429
// envelope as the other media routes, not a 500.
describe('DeepgramController — budget refusal wiring', () => {
  it('attaches the budget-refusal filter to the controller', () => {
    const filters = Reflect.getMetadata(EXCEPTION_FILTERS_METADATA, DeepgramController) ?? [];

    expect(filters).toContain(MediaBudgetFilter);
  });
});
