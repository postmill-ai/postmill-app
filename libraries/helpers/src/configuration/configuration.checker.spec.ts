import { describe, expect, it } from 'vitest';
import { ConfigurationChecker } from './configuration.checker';

const checkerWithStorage = (storageProvider?: string) => {
  const checker = new ConfigurationChecker();
  checker.cfg = {
    STORAGE_PROVIDER: storageProvider,
    S3_ACCESS_KEY_ID: 'access',
    S3_SECRET_ACCESS_KEY: 'do-not-print-this-secret',
    S3_BUCKET: 'bucket',
    S3_REGION: 'fsn1',
    S3_ENDPOINT: 'https://fsn1.your-objectstorage.com',
    S3_PUBLIC_URL: 'https://bucket.fsn1.your-objectstorage.com',
  };
  return checker;
};

describe('ConfigurationChecker fatal validation', () => {
  it('warns but does not stop boot for a JWT_SECRET shorter than 32 characters', () => {
    const checker = new ConfigurationChecker();
    checker.cfg = {
      JWT_SECRET: 'x'.repeat(31),
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postmill',
      FRONTEND_URL: 'https://app.example.com',
    };

    checker.checkFatal();

    expect(checker.getFatalIssues()).toEqual([]);
    expect(checker.getIssues().join('\n')).toContain(
      'JWT_SECRET is shorter than 32 characters',
    );
  });
});

describe('ConfigurationChecker missing JWT_SECRET', () => {
  it('makes a missing JWT_SECRET fatal', () => {
    const checker = new ConfigurationChecker();
    checker.cfg = {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postmill',
      FRONTEND_URL: 'https://app.example.com',
    };

    checker.checkFatal();

    expect(checker.getFatalIssues().join('\n')).toContain(
      'JWT_SECRET is not set',
    );
  });
});

describe('ConfigurationChecker FRONTEND_URL protocol validation', () => {
  it('warns at boot when FRONTEND_URL is not https in production', () => {
    const checker = new ConfigurationChecker();
    checker.cfg = {
      NODE_ENV: 'production',
      FRONTEND_URL: 'http://example.com',
    };

    checker.checkFrontendUrlHttps();

    expect(checker.getIssues().join('\n')).toContain(
      'FRONTEND_URL is not https in production',
    );
  });

  it('does not warn for an https FRONTEND_URL in production', () => {
    const checker = new ConfigurationChecker();
    checker.cfg = {
      NODE_ENV: 'production',
      FRONTEND_URL: 'https://example.com',
    };

    checker.checkFrontendUrlHttps();

    expect(checker.getIssues()).toEqual([]);
  });

  it('does not warn outside production', () => {
    const checker = new ConfigurationChecker();
    checker.cfg = {
      NODE_ENV: 'development',
      FRONTEND_URL: 'http://localhost:4200',
    };

    checker.checkFrontendUrlHttps();

    expect(checker.getIssues()).toEqual([]);
  });
});

describe('ConfigurationChecker storage validation', () => {
  it('accepts the default local configuration', () => {
    const checker = checkerWithStorage();
    checker.checkStorage();
    expect(checker.hasFatalIssues()).toBe(false);
  });

  it('accepts a complete S3 configuration', () => {
    const checker = checkerWithStorage('s3');
    checker.checkStorage();
    expect(checker.hasFatalIssues()).toBe(false);
  });

  it('makes an unknown storage provider fatal', () => {
    const checker = checkerWithStorage('unknown');
    checker.checkStorage();
    expect(checker.getFatalIssues()).toContain(
      'STORAGE_PROVIDER must be either "local" or "s3".',
    );
  });

  it('reports missing settings without exposing credentials', () => {
    const checker = checkerWithStorage('s3');
    delete checker.cfg.S3_BUCKET;
    checker.checkStorage();
    expect(checker.getFatalIssues()).toContain(
      'S3_BUCKET is required when STORAGE_PROVIDER=s3.',
    );
    expect(checker.getIssues().join('\n')).not.toContain('do-not-print-this-secret');
  });
});
