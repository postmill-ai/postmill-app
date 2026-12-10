import { describe, expect, it } from 'vitest';

// Regression guard for Node >= 24/26: @copilotkit/react-textarea pulls in
// @mui/material, whose ESM files import directories such as
// `@mui/utils/composeClasses`. Node's native ESM loader rejects those with
// ERR_UNSUPPORTED_DIR_IMPORT, so the Vitest config must inline MUI instead of
// externalizing it. Importing the real package (not a mock) keeps that
// resolver configuration honest.
describe('CopilotKit textarea ESM imports', () => {
  // The real package pulls in inlined MUI, so the cold ESM transform can take
  // well over the default 5s on slower machines. This is still a resolver
  // regression guard, just a slow one.
  it(
    'can be imported without Node directory-import errors',
    async () => {
      const mod = await import('@copilotkit/react-textarea');
      expect(mod.CopilotTextarea).toBeDefined();
    },
    60_000
  );
});
