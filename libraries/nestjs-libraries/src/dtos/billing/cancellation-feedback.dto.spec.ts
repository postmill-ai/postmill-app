import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { CancellationFeedbackDto } from './cancellation-feedback.dto';

describe('CancellationFeedbackDto', () => {
  it('accepts supported reasons and bounded optional feedback', async () => {
    const dto = plainToInstance(CancellationFeedbackDto, {
      reason: 'too_expensive', feedback: 'short',
    });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('rejects unknown reasons and overlong feedback', async () => {
    expect((await validate(plainToInstance(CancellationFeedbackDto, { reason: 'invented' })))
      .map((error) => error.property)).toContain('reason');
    expect((await validate(plainToInstance(CancellationFeedbackDto, { feedback: 'x'.repeat(2001) })))
      .map((error) => error.property)).toContain('feedback');
  });
});
