import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { OrganizationProfileDto } from './organization-profile.dto';

const toDto = (input: Record<string, unknown>) => plainToInstance(OrganizationProfileDto, input);
const errorsFor = async (input: Record<string, unknown>) =>
  (await validate(toDto(input))).map((error) => error.property);

describe('OrganizationProfileDto', () => {
  it('trims the name and turns blank optional fields into null', async () => {
    const dto = toDto({ name: '  Acme  ', city: '   ', phone: ' +1 555 0100 ', primaryContactEmail: '' });

    expect(await validate(dto)).toHaveLength(0);
    expect(dto.name).toBe('Acme');
    expect(dto.city).toBeNull();
    expect(dto.phone).toBe('+1 555 0100');
    expect(dto.primaryContactEmail).toBeNull();
  });

  it('requires a non-blank name', async () => {
    expect(await errorsFor({ name: '   ' })).toEqual(['name']);
    expect(await errorsFor({})).toEqual(['name']);
  });

  it('validates the contact email only when one is given', async () => {
    expect(await errorsFor({ name: 'Acme', primaryContactEmail: 'nope' })).toEqual(['primaryContactEmail']);
    expect(await errorsFor({ name: 'Acme', primaryContactEmail: 'ops@example.test' })).toEqual([]);
  });

  it('caps field lengths', async () => {
    expect(await errorsFor({ name: 'Acme', postalCode: 'x'.repeat(21) })).toEqual(['postalCode']);
    expect(await errorsFor({ name: 'a'.repeat(121) })).toEqual(['name']);
  });
});
