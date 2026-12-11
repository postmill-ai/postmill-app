import { describe, it, expect, afterEach } from 'vitest';
import { ValidUrlPath } from './valid.url.path';

const validator = new ValidUrlPath();
const validate = (value: unknown) =>
  validator.validate(value as string, {} as any);

const savedRestrict = process.env.RESTRICT_UPLOAD_DOMAINS;

afterEach(() => {
  if (savedRestrict === undefined) delete process.env.RESTRICT_UPLOAD_DOMAINS;
  else process.env.RESTRICT_UPLOAD_DOMAINS = savedRestrict;
});

describe('ValidUrlPath', () => {
  it('accepts absolute http(s) URLs and uploaded paths when unrestricted', () => {
    delete process.env.RESTRICT_UPLOAD_DOMAINS;
    expect(validate('https://cdn.example.com/a.png')).toBe(true);
    expect(validate('http://cdn.example.com/a.png?x=1')).toBe(true);
    expect(validate('/uploads/org/a.png')).toBe(true);
    expect(validate('uploads/org/a.png')).toBe(true);
  });

  it('rejects traversal, NUL and non-http schemes', () => {
    delete process.env.RESTRICT_UPLOAD_DOMAINS;
    expect(validate('/../../etc/passwd.png')).toBe(false);
    expect(validate('/uploads/%2e%2e/%2e%2e/secret.png')).toBe(false);
    expect(validate('..\\secret.png')).toBe(false);
    expect(validate('/uploads/a\0.png')).toBe(false);
    expect(validate('file:///etc/passwd.png')).toBe(false);
    expect(validate('data:image/png;base64,AAAA')).toBe(false);
  });

  it('compares the host, not a substring, when restricted', () => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'app.example.com';
    expect(validate('https://app.example.com/uploads/a.png')).toBe(true);
    expect(validate('https://app.example.com:8443/uploads/a.png')).toBe(true);
    expect(validate('https://evilapp.example.com/uploads/a.png')).toBe(false);
    expect(validate('https://app.example.com.evil.com/uploads/a.png')).toBe(
      false
    );
    expect(validate('https://example.com/uploads/a.png')).toBe(false);
    expect(validate('/uploads/a.png')).toBe(false);
  });

  it('honours explicit ports and full-origin entries', () => {
    process.env.RESTRICT_UPLOAD_DOMAINS = 'http://localhost:4200,https://cdn.example.com';
    expect(validate('http://localhost:4200/uploads/a.png')).toBe(true);
    expect(validate('http://localhost:4300/uploads/a.png')).toBe(false);
    expect(validate('https://cdn.example.com/a.png')).toBe(true);
  });
});
