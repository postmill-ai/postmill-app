import { describe, expect, it } from 'vitest';

// Regression guard for Node >= 24/26: @copilotkit/react-textarea pulls in
// @mui/material, whose ESM files import directories such as
// `@mui/utils/composeClasses`. Node's native ESM loader rejects those with
// ERR_UNSUPPORTED_DIR_IMPORT, so the Vitest config must inline MUI instead of
// externalizing it. Importing the real package (not a mock) keeps that
// resolver configuration honest.
describe('CopilotKit textarea ESM imports', () => {
  // Most of this import is @copilotkit/react-core, not the inlined MUI
  // Chip/Avatar. It takes about 3s in CI and can pass 30s on a loaded machine.
  // A resolver regression still fails at once with ERR_UNSUPPORTED_DIR_IMPORT.
  it(
    'can be imported without Node directory-import errors',
    async () => {
      const mod = await import('@copilotkit/react-textarea');
      expect(mod.CopilotTextarea).toBeDefined();
    },
    60_000
  );
});
