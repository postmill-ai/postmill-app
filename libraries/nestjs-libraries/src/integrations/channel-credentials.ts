import { BadRequestException } from '@nestjs/common';

export interface ChannelCredentialField {
  key: string;
  label: string;
  validation: string;
}

export interface ChannelCredentialProvider {
  customFields?: (() => Promise<ChannelCredentialField[]>) | false;
  isChromeExtension?: boolean;
  extensionCookies?: Array<{ name: string }>;
}

const MAX_CREDENTIAL_FIELDS = 50;
const MAX_CREDENTIAL_VALUE_LENGTH = 8192;
const MAX_CREDENTIAL_PAYLOAD_BYTES = 64 * 1024;

function plainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('Invalid credentials');
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new BadRequestException('Invalid credentials');
  }

  return value as Record<string, unknown>;
}

function compileValidation(validation: string): RegExp {
  const splitter = validation.split('/');
  if (splitter.length < 3) {
    throw new BadRequestException('Invalid credential validation');
  }

  const flags = splitter.pop() as string;
  const pattern = splitter.slice(1).join('/');

  try {
    return new RegExp(pattern, flags);
  } catch {
    throw new BadRequestException('Invalid credential validation');
  }
}

function assertValue(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new BadRequestException(`${label} is invalid`);
  }

  if (value.length > MAX_CREDENTIAL_VALUE_LENGTH) {
    throw new BadRequestException(`${label} is invalid`);
  }

  return value;
}

function assertPayloadSize(value: Record<string, string>): void {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_CREDENTIAL_PAYLOAD_BYTES) {
    throw new BadRequestException('Invalid credentials');
  }
}

/**
 * Validates direct-channel account credentials against the provider's own
 * field descriptors, then serializes them exactly as the provider's
 * authenticate() expects (UTF-8 JSON, base64 encoded).
 *
 * Encoding happens on the server so a browser `btoa()` cannot throw on
 * non-Latin-1 credentials and a value containing `+` can never be corrupted by
 * URL query parsing. The value is stored server-side under the OAuth state and
 * never placed in a callback URL.
 */
export function serializeDirectChannelCredentials(
  fields: ChannelCredentialField[],
  credentials: unknown
): string {
  if (fields.length > MAX_CREDENTIAL_FIELDS) {
    throw new BadRequestException('Invalid credential validation');
  }

  const input = plainObject(credentials);
  const allowed = new Set(fields.map((field) => field.key));

  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new BadRequestException('Invalid credentials');
    }
  }

  const sanitized: Record<string, string> = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(input, field.key)) {
      throw new BadRequestException(`${field.label} is invalid`);
    }

    const value = assertValue(input[field.key], field.label);
    const regex = compileValidation(field.validation);
    regex.lastIndex = 0;

    if (!regex.test(value)) {
      throw new BadRequestException(`${field.label} is invalid`);
    }

    sanitized[field.key] = value;
  }

  assertPayloadSize(sanitized);
  return Buffer.from(JSON.stringify(sanitized), 'utf8').toString('base64');
}

/**
 * Browser-extension channels submit the cookies captured by the extension.
 * Only the provider's declared cookie names are accepted; the extension-owned
 * values are passed through byte-for-byte.
 */
export function serializeExtensionCookieCredentials(
  cookieNames: string[],
  credentials: unknown
): string {
  const input = plainObject(credentials);
  const keys = Object.keys(input);

  if (keys.length > MAX_CREDENTIAL_FIELDS) {
    throw new BadRequestException('Invalid credentials');
  }

  const allowed = new Set(cookieNames.filter(Boolean));
  const sanitized: Record<string, string> = {};

  for (const key of keys) {
    if (allowed.size > 0 && !allowed.has(key)) {
      throw new BadRequestException('Invalid credentials');
    }

    sanitized[key] = assertValue(input[key], key);
  }

  assertPayloadSize(sanitized);
  return Buffer.from(JSON.stringify(sanitized), 'utf8').toString('base64');
}

export async function serializeChannelCredentials(
  provider: ChannelCredentialProvider,
  credentials: unknown
): Promise<string> {
  if (typeof provider.customFields === 'function') {
    return serializeDirectChannelCredentials(
      await provider.customFields(),
      credentials
    );
  }

  if (provider.isChromeExtension) {
    return serializeExtensionCookieCredentials(
      (provider.extensionCookies || []).map((cookie) => cookie.name),
      credentials
    );
  }

  throw new BadRequestException(
    'Integration does not accept direct credentials'
  );
}
