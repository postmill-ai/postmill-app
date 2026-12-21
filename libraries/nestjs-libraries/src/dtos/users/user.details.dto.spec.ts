import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UserDetailDto } from './user.details.dto';

const validate = (body: Record<string, unknown>) =>
  validateSync(plainToInstance(UserDetailDto, body));

describe('UserDetailDto', () => {
  it('accepts a chosen profile picture sent as plain JSON', () => {
    expect(
      validate({
        fullname: 'Maya Lindqvist',
        picture: { id: 'file-1', path: 'https://cdn.example.com/uploads/me.png' },
      })
    ).toEqual([]);
  });

  it('still rejects a picture without a path', () => {
    const errors = validate({ fullname: 'Maya Lindqvist', picture: { id: 'file-1' } });
    expect(errors.map((error) => error.property)).toContain('picture');
  });

  it('allows saving without a picture', () => {
    expect(validate({ fullname: 'Maya Lindqvist', picture: null })).toEqual([]);
  });
});
