import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initializeSentryClient,
  POSTMILL_FEEDBACK_THEME,
} from '@postmill-ai/react/sentry/initialize.sentry.client';

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  feedbackIntegration: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  init: mocks.init,
  consoleLoggingIntegration: vi.fn(),
  browserTracingIntegration: vi.fn(),
  browserProfilingIntegration: vi.fn(),
  replayIntegration: vi.fn(),
  feedbackIntegration: mocks.feedbackIntegration,
  replayCanvasIntegration: vi.fn(),
}));

describe('Sentry feedback theme', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps Postmill colors in the integration for runtime theme changes', () => {
    initializeSentryClient(
      'production',
      'https://public@sentry.example/1'
    );

    expect(mocks.feedbackIntegration).toHaveBeenCalledWith({
      autoInject: false,
      showBranding: false,
      showName: false,
      showEmail: false,
      ...POSTMILL_FEEDBACK_THEME,
    });
    expect(mocks.init).toHaveBeenCalledWith(
      expect.objectContaining({ sendDefaultPii: false })
    );
  });
});
