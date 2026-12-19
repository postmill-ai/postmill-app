import XHRUpload from '@uppy/xhr-upload';
import Transloadit from '@uppy/transloadit';
import { csrfHeader } from '@postmill-ai/helpers/utils/csrf.header';
const fetchUploadApiEndpoint = async (
  fetch: any,
  endpoint: string,
  data: any
) => {
  const res = await fetch(`/media/${endpoint}`, {
    method: 'POST',
    body: JSON.stringify(data),
    headers: {
      accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });
  return res.json();
};

/**
 * Extra hooks for the local upload path. XHRUpload talks to
 * `/files/upload-server` with a bare XMLHttpRequest, so it bypasses the
 * `useFetch` wrapper and never sees `afterRequest` — the caller has to react to
 * its responses itself.
 */
export type LocalUploadOptions = {
  /**
   * Whether Uppy should retry a failed request. XHRUpload retries every non-2xx
   * response by default; a request that failed for a reason the caller handles
   * itself (such as a revoked workspace) would only be repeated four times and
   * delay the caller's notice.
   */
  shouldRetry?: (xhr: XMLHttpRequest) => boolean;
  /**
   * Observe every HTTP response before Uppy turns a failure into
   * `upload-error`/`error` events. The caller needs this for a revoked
   * workspace: Uppy's `error` listeners may clear the uploader state, which
   * would drop the metadata of files that are still uploading before the
   * caller can report the rows that already stored.
   */
  onAfterResponse?: (xhr: XMLHttpRequest) => void;
};

// Define the factory to return appropriate Uppy configuration
export const getUppyUploadPlugin = (
  provider: string,
  fetch: any,
  backendUrl: string,
  transloadit: string[] = [],
  localOptions: LocalUploadOptions = {}
) => {
  switch (provider) {
    case 'transloadit':
      return {
        plugin: Transloadit,
        options: {
          waitForEncoding: true,
          alwaysRunAssembly: true,
          assemblyOptions: {
            params: {
              auth: { key: transloadit[0] },
              template_id: transloadit[1],
            },
          },
        },
      };
    case 'local':
      return {
        plugin: XHRUpload,
        options: {
          endpoint: `${backendUrl}/files/upload-server`,
          withCredentials: true,
          formData: true,
          allowedMetaFields: ['folderId', 'saveAttemptKey'],
          shouldRetry: (xhr: XMLHttpRequest) =>
            localOptions.shouldRetry
              ? localOptions.shouldRetry(xhr)
              : xhr.status === 0 || xhr.status >= 500,
          // XHRUpload bypasses the `useFetch` wrapper, so it never picks up the
          // CSRF header that csrf.middleware requires on cookie-authenticated
          // mutating routes — without this every upload 403s. Must stay a
          // function: Uppy is instantiated once per component and evaluates this
          // per request, so a snapshot would go stale when the cookie rotates.
          headers: () => ({ ...csrfHeader() }),
          onAfterResponse: (xhr: XMLHttpRequest) =>
            localOptions.onAfterResponse?.(xhr),
        },
      };

    // Add more cases for other cloud providers
    default:
      throw new Error(`Unsupported storage provider: ${provider}`);
  }
};
