import {
  ValidationArguments,
  ValidatorConstraintInterface,
  ValidatorConstraint,
} from 'class-validator';
import {
  hasPostableMediaExtension,
  POSTABLE_MEDIA_EXTENSIONS,
  UPLOAD_MIME_EXTENSIONS,
} from '../upload-limits.client';
import { hasExtension } from './has.extension';

@ValidatorConstraint({ name: 'checkValidExtension', async: false })
export class ValidUrlExtension implements ValidatorConstraintInterface {
  validate(text: string, args: ValidationArguments) {
    // Derived from the upload allowlist (image/video subset) and matched
    // case-insensitively, so an upload the app accepted can always be attached
    // and an external `.JPG` URL is not rejected.
    return hasPostableMediaExtension(text);
  }

  defaultMessage(args: ValidationArguments) {
    // here you can provide default error message if validation failed
    return `File must have a valid extension: ${POSTABLE_MEDIA_EXTENSIONS.map(
      (extension) => `.${extension}`,
    ).join(', ')}`;
  }
}

const URL_IMPORT_EXTENSIONS = [
  ...POSTABLE_MEDIA_EXTENSIONS,
  ...UPLOAD_MIME_EXTENSIONS['image/tiff'],
] as const;

@ValidatorConstraint({ name: 'checkValidUrlImportExtension', async: false })
export class ValidUrlImportExtension implements ValidatorConstraintInterface {
  validate(text: string, args: ValidationArguments) {
    // Legacy URL imports also accept TIFF (converted to PNG by the import
    // handlers), while post attachments remain limited to postable media.
    return (
      hasPostableMediaExtension(text) ||
      hasExtension(text, ...UPLOAD_MIME_EXTENSIONS['image/tiff'])
    );
  }

  defaultMessage(args: ValidationArguments) {
    return `File must have a valid extension: ${URL_IMPORT_EXTENSIONS.map(
      (extension) => `.${extension}`,
    ).join(', ')}`;
  }
}

const decode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const hasTraversalSegment = (value: string): boolean =>
  value.split(/[\\/]+/).includes('..');

/**
 * Match an absolute URL's host against RESTRICT_UPLOAD_DOMAINS.
 *
 * Entries may be bare hosts (`app.example.com`, `localhost:4200`) or full
 * origins (`https://app.example.com`). A bare host without a port matches that
 * exact hostname on any port; an entry with a port matches host + port.
 */
const hostMatches = (url: URL, restricted: string): boolean => {
  return restricted
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .some((entry) => {
      const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(entry)
        ? entry
        : `https://${entry}`;
      let allowed: URL;
      try {
        allowed = new URL(candidate);
      } catch {
        return false;
      }

      if (allowed.host.toLowerCase() === url.host.toLowerCase()) {
        return true;
      }

      // No explicit port in the configured entry: a domain-only allowlist entry
      // accepts the same hostname on any port (e.g. localhost in local dev).
      const hasExplicitPort = /:\d+$/.test(entry);
      return (
        !hasExplicitPort &&
        allowed.hostname.toLowerCase() === url.hostname.toLowerCase()
      );
    });
};

@ValidatorConstraint({ name: 'checkValidPath', async: false })
export class ValidUrlPath implements ValidatorConstraintInterface {
  validate(text: string, args: ValidationArguments) {
    if (typeof text !== 'string' || !text) {
      return false;
    }

    if (text.includes('\0') || decode(text).includes('\0')) {
      return false;
    }

    // A scheme is only acceptable when it is http(s); a `file:`, `data:` or
    // Windows-drive-looking value is not a media path.
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      if (!/^https?:\/\//i.test(text)) {
        return false;
      }
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return false;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return false;
      }
      // Only the URL path can name a media file; `..` in a query string is
      // ordinary data and must not make a legitimate URL fail validation.
      if (hasTraversalSegment(decode(url.pathname))) {
        return false;
      }

      const restricted = process.env.RESTRICT_UPLOAD_DOMAINS?.trim();
      if (!restricted) {
        return true;
      }
      return hostMatches(url, restricted);
    }

    // A relative/uploaded path. When RESTRICT_UPLOAD_DOMAINS is set the media
    // has to be an absolute URL on one of the allowed hosts (the previous
    // substring check behaved this way too).
    if (hasTraversalSegment(decode(text))) {
      return false;
    }
    return !process.env.RESTRICT_UPLOAD_DOMAINS?.trim();
  }

  defaultMessage(args: ValidationArguments) {
    if (process.env.RESTRICT_UPLOAD_DOMAINS) {
      return (
        'URL must be hosted on one of these domains: ' +
        process.env.RESTRICT_UPLOAD_DOMAINS +
        '. Make sure you first use the upload API route.'
      );
    }
    return 'Media path must be an http(s) URL or an uploaded file path without traversal segments';
  }
}
