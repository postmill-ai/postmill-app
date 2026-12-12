import { describe, expect, it } from 'vitest';
import { resolveIdriveE2Endpoint } from '../storage.adapter';

const DOCUMENTED_REGIONS = [
  'us-west-1',
  'us-west-2',
  'us-west-3',
  'us-west-4',
  'us-southwest-1',
  'us-midwest-1',
  'us-central-1',
  'us-east-1',
  'us-southeast-1',
  'ca-east-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-west-4',
  'eu-central-1',
  'eu-central-2',
  'eu-south-1',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-northeast-1',
];

describe('IDrive e2 endpoint resolution', () => {
  it.each(DOCUMENTED_REGIONS)(
    'derives the documented IDrive endpoint for %s',
    (region) => {
      expect(resolveIdriveE2Endpoint(region, undefined)).toBe(
        `https://s3.${region}.idrivee2.com`,
      );
    },
  );

  it('normalises region casing and surrounding whitespace', () => {
    expect(resolveIdriveE2Endpoint(' US-EAST-1 ', '')).toBe(
      'https://s3.us-east-1.idrivee2.com',
    );
  });

  it('uses an explicit custom endpoint when supplied', () => {
    expect(
      resolveIdriveE2Endpoint('us-east-1', 'https://storage.example.com'),
    ).toBe('https://storage.example.com');
  });

  it('never derives a cloudstorage.ide.com host', () => {
    for (const region of DOCUMENTED_REGIONS) {
      expect(resolveIdriveE2Endpoint(region, undefined)).not.toContain(
        'cloudstorage.ide.com',
      );
    }
  });

  it('rejects an unknown or blank region before any outbound request', () => {
    expect(() => resolveIdriveE2Endpoint('ewr1', undefined)).toThrow(
      /documented region code/,
    );
    expect(() => resolveIdriveE2Endpoint(undefined, undefined)).toThrow(
      /documented region code/,
    );
    expect(() => resolveIdriveE2Endpoint('   ', '   ')).toThrow(
      /documented region code/,
    );
  });
});
