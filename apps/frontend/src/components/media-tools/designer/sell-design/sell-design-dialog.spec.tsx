import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { SellDesignDialog } from './sell-design-dialog';
import { TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS } from '@postmill-ai/helpers/utils/template.store.submission.retention';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  decisionOpen: vi.fn(),
  captureForm: vi.fn(),
  status: {} as any,
  pairing: {} as any,
  latest: null as any,
  submission: null as any,
  preflight: null as any,
  statusFailures: false,
  optionsFailures: false,
  latestFailures: false,
  preflightFailures: false,
  resumeResponse: null as any,
  cancelResponse: null as any,
  emptyLatest: false,
  statusTimes: [] as number[],
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce((text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)), fallback),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: mocks.decisionOpen }),
}));
vi.mock('@postmill-ai/frontend/components/settings/template-store/use-template-store-status', () => ({
  useTemplateStoreStatus: () => mocks.status,
}));
vi.mock('@postmill-ai/frontend/components/settings/template-store/use-template-store-pairing', () => ({
  useTemplateStorePairing: () => mocks.pairing,
}));
vi.mock('./sell-design-form', async () => {
  const React = await import('react');
  return {
    SellDesignForm: (props: any) => {
      mocks.captureForm(props);
      const [entry, setEntry] = React.useState('');
      return (
        <div>
          <span>Mock listing form</span>
          <input aria-label="Mock entry" value={entry} onChange={(event) => setEntry(event.target.value)} />
          <button onClick={() => props.onSubmitted({ id: 'submission-new', status: 'queued', name: 'Summer Sale', storeOrigin: 'https://templates.postmill.ai' })}>Complete mock submission</button>
        </div>
      );
    },
  };
});

const response = (body: any, ok = true, status = 200) => ({
  ok,
  status,
  json: vi.fn().mockResolvedValue(body),
  text: vi.fn().mockResolvedValue(JSON.stringify(body) ?? ''),
});

const makeSubmission = (status: string, extra: Record<string, unknown> = {}) => ({
  id: 'submission-1',
  status,
  storeOrigin: 'https://templates.postmill.ai',
  name: 'Summer Sale',
  ...extra,
});

const makePreflight = () => ({
  jobReady: true,
  docVersion: 17,
  mode: 'video',
  outputs: [{ id: 'output-1', name: 'Instagram Story', width: 1080, height: 1920, pageCount: 1 }],
  rights: { stock: false, customFonts: false, fontFamilies: [] as never[], externalHosts: [] as never[] },
  missingAssets: [] as never[],
  videoExports: { required: 1, available: 3 },
});

const connectedStatus = () => ({
  storeOrigin: 'https://templates.postmill.ai',
  organization: { id: 'org-1', name: 'Organization' },
  configuration: {
    trustedRedirect: true,
    expectedStoreCallback: 'https://app.example.com/callback',
    installDiscoveryUrl: 'https://app.example.com',
    reachabilityRequired: false,
  },
  pairing: {
    accountId: 'account-1',
    accountName: 'Seller',
    scopes: [] as never[],
    needsRepair: false,
    connectedAt: '2026-01-01',
  },
});

const defaultDoc = () => ({
  mode: 'video',
  outputs: [{ id: 'output-1', name: 'Canvas output', width: 1080, height: 1920, children: [] as never[] }],
});

const state = {
  designName: 'Summer Sale',
  designId: 'design-1' as string | null,
  isDirty: false,
  doc: defaultDoc(),
};
const store = (selector: any) => selector(state);

const routeFetch = (url: string, init?: any) => {
  if (url === '/template-store/options') {
    return Promise.resolve(mocks.optionsFailures ? response({ message: 'Unavailable' }, false, 500) : response({ terms: {}, categories: {} }));
  }
  if (url === '/template-store/designs/design-1/latest') {
    if (mocks.latestFailures) return Promise.resolve(response({ message: 'Unavailable' }, false, 500));
    const latestResponse = response(mocks.latest);
    if (mocks.emptyLatest) latestResponse.text.mockResolvedValue('');
    return Promise.resolve(latestResponse);
  }
  if (url === '/template-store/designs/design-1/preflight') {
    return Promise.resolve(mocks.preflightFailures ? response({ message: 'Unavailable' }, false, 500) : response(mocks.preflight));
  }
  if (url === '/template-store/submissions/submission-1/retry' && init?.method === 'POST') {
    return Promise.resolve(mocks.resumeResponse || response(makeSubmission('queued')));
  }
  if (url === '/template-store/submissions/submission-1/cancel' && init?.method === 'POST') {
    return Promise.resolve(mocks.cancelResponse || response({ cancelled: true }));
  }
  if (url === '/template-store/submissions/submission-1') {
    mocks.statusTimes.push(Date.now());
    return Promise.resolve(mocks.statusFailures ? response({ message: 'Unavailable' }, false, 500) : response(mocks.submission));
  }
  return Promise.resolve(response({ message: `Unexpected request: ${url}` }, false, 404));
};

const renderDialog = (props: Record<string, unknown> = {}) => {
  const onDirtyChange = vi.fn();
  const swrValue = { provider: () => new Map(), dedupingInterval: 0 };
  const tree = () => (
    <SWRConfig value={swrValue}>
      <SellDesignDialog
        store={store}
        saveDesign={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
        onDirtyChange={onDirtyChange}
        {...props}
      />
    </SWRConfig>
  );
  const result = render(tree());
  return { ...result, onDirtyChange, rerenderDialog: () => result.rerender(tree()) };
};

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const statusCalls = () => mocks.fetch.mock.calls.filter(([url, init]) => url === '/template-store/submissions/submission-1' && !init?.method);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  state.designId = 'design-1';
  state.isDirty = false;
  state.doc = defaultDoc();
  mocks.latest = null;
  mocks.submission = makeSubmission('queued');
  mocks.preflight = makePreflight();
  mocks.statusFailures = false;
  mocks.optionsFailures = false;
  mocks.latestFailures = false;
  mocks.preflightFailures = false;
  mocks.resumeResponse = null;
  mocks.cancelResponse = null;
  mocks.emptyLatest = false;
  mocks.statusTimes = [];
  mocks.status = {
    data: connectedStatus(),
    error: null,
    isLoading: false,
    mutate: vi.fn().mockImplementation(async () => mocks.status.data),
  };
  mocks.pairing = {
    waiting: false,
    error: '',
    result: null,
    start: vi.fn(),
    cancel: vi.fn(),
    clearResult: vi.fn(),
  };
  mocks.decisionOpen.mockResolvedValue(true);
  mocks.fetch.mockImplementation(routeFetch);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

describe('SellDesignDialog review states', () => {
  it.each([
    ['pending_review', 'Your design is pending review'],
    ['live', 'Your design is live'],
    ['rejected', 'The listing was not approved'],
    ['failed', 'The submission could not be completed'],
    ['suspended', 'Paused by the store'],
    ['delisted', 'Removed from sale'],
    ['deleted', 'Deleted from the storefront'],
    ['needs_reconciliation', 'Check the selling dashboard'],
    ['cancelled', 'The submission was cancelled'],
    ['moderated', 'The store moderated this listing'],
    ['future_state', 'This listing has a new store status'],
  ])('routes %s to its result without starting submission polling', async (status, title) => {
    mocks.latest = makeSubmission(status);
    mocks.submission = mocks.latest;
    renderDialog();
    expect(await screen.findByText(title)).toBeTruthy();
    expect(statusCalls()).toHaveLength(0);
  });

  it('offers resume and cancel for an unsupported store field without duplicate-risk copy', async () => {
    mocks.latest = makeSubmission('needs_reconciliation', {
      errorCode: 'store_validation_unknown',
      processingError: 'property mediaOrigin should not exist',
    });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText('Store and install versions are incompatible')).toBeTruthy();
    expect(screen.getByText(new RegExp(`Your files are preserved for ${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image} days \\(${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video} days for video submissions\\)`))).toBeTruthy();
    expect(screen.queryByText(/duplicate listing/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Start a new submission/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel submission' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume submission' }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/retry', { method: 'POST' }));
  });

  it('explains an expired store-validation hold without duplicate-risk copy', async () => {
    mocks.latest = makeSubmission('failed', {
      errorCode: 'store_validation_expired',
      processingError: 'The submission expired before a safe outcome was established',
    });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText(new RegExp(`kept for ${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.image} days \\(${TEMPLATE_STORE_SUBMISSION_RETENTION_DAYS.video} days for video submissions\\)`))).toBeTruthy();
    expect(screen.getByText(/Its files have now been released/)).toBeTruthy();
    expect(screen.queryByText(/safe outcome|Reconcile it|duplicate/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Start a new submission' })).toBeTruthy();
  });

  it('uses a localized fallback label for unknown statuses instead of the raw status', async () => {
    mocks.latest = makeSubmission('future_state');
    mocks.submission = mocks.latest;
    renderDialog();
    expect(await screen.findByText('This listing has a new store status')).toBeTruthy();
    expect(screen.getByText('Unknown status')).toBeTruthy();
    expect(screen.queryByText('future state')).toBeNull();
  });

  it.each([
    ['cancelled', 'Start a new submission'],
    ['suspended', 'Submit a new version'],
    ['delisted', 'Submit a new version'],
    ['deleted', 'Submit a new version'],
  ])('offers a new attempt for %s', async (status, action) => {
    mocks.latest = makeSubmission(status);
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: action }));
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(mocks.decisionOpen).not.toHaveBeenCalled();
  });

  it('uses specific package-size failure copy', async () => {
    mocks.latest = makeSubmission('failed', { errorCode: 'submission_too_large' });
    renderDialog();
    expect(await screen.findByText(/exceeds the store size limits/)).toBeTruthy();
  });

  it('uses localized handler-unavailable copy instead of the operator-facing backend message', async () => {
    mocks.latest = makeSubmission('failed', {
      errorCode: 'handler_unavailable',
      processingError: 'The submission never started processing. The connected Inngest app may not have the template-store handler registered; re-sync it, then resume this submission.',
    });
    renderDialog();
    expect(await screen.findByText(/did not start processing/)).toBeTruthy();
    expect(screen.queryByText(/re-sync it/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume submission' })).toBeTruthy();
  });

  it('shows a destination mismatch without polling and explains the resume error', async () => {
    mocks.latest = makeSubmission('ready', {
      errorCode: 'destination_mismatch',
      processingError: 'This submission belongs to a different Postmill Templates store or seller account.',
    });
    mocks.submission = mocks.latest;
    mocks.resumeResponse = response({ error: 'destination_mismatch' }, false, 400);
    renderDialog();

    expect(await screen.findByText('This submission belongs to another store account')).toBeTruthy();
    expect(statusCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Resume submission' }));
    expect(await screen.findByText('This submission belongs to a different store account. Reconnect that account in Settings, then resume this submission.')).toBeTruthy();
  });

  it('flags an accepted listing whose store account changed', async () => {
    mocks.latest = makeSubmission('live', { destinationMismatch: true });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText('Your design is live')).toBeTruthy();
    expect(screen.getByText('This listing belongs to a different store account. Reconnect that account in Settings to refresh its status.')).toBeTruthy();
  });

  it('does not offer to resume an accepted listing whose store account changed', async () => {
    mocks.latest = makeSubmission('submitted', { storeTemplateId: 'tpl-1', destinationMismatch: true });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText('This listing belongs to a different store account. Reconnect that account in Settings to refresh its status.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume submission' })).toBeNull();
  });

  it('offers cancel and a new submission for a legacy unbound active submission and cancels before reopening the form', async () => {
    mocks.latest = makeSubmission('ready', { errorCode: 'destination_mismatch', destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText('Original store account not recorded')).toBeTruthy();
    expect(screen.getByText(/created before Postmill recorded its store account/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume submission' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel submission' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new submission' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/cancel', { method: 'POST' }));
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(mocks.decisionOpen).not.toHaveBeenCalled();
  });

  it('cancels a legacy unbound active submission from its progress actions', async () => {
    mocks.latest = makeSubmission('ready', { destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel submission' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/cancel', { method: 'POST' }));
    expect(await screen.findByText('The submission was cancelled')).toBeTruthy();
    expect(screen.getByText(/created before Postmill recorded its store account/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start a new submission' })).toBeTruthy();
  });

  it('requires duplicate-risk confirmation and cancels a legacy unbound uncertain submission before a new attempt', async () => {
    mocks.latest = makeSubmission('uncertain', { destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Start a new submission' }));

    await waitFor(() => expect(mocks.decisionOpen).toHaveBeenCalledTimes(1));
    expect(mocks.decisionOpen.mock.calls[0][0].description).toMatch(/duplicate listing/);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/cancel', { method: 'POST' }));
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
  });

  it('requires duplicate-risk confirmation before starting a new submission from a legacy accepted listing', async () => {
    mocks.latest = makeSubmission('live', { destinationUnbound: true, storeTemplateId: 'tpl-1' });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText('Your design is live')).toBeTruthy();
    expect(screen.getByText(/created before Postmill recorded its store account/)).toBeTruthy();
    expect(screen.queryByText(/Reconnect that account/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new submission' }));

    await waitFor(() => expect(mocks.decisionOpen).toHaveBeenCalledTimes(1));
    expect(mocks.decisionOpen.mock.calls[0][0].description).toMatch(/duplicate listing/);
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(mocks.fetch.mock.calls.some(([url]: any[]) => url === '/template-store/submissions/submission-1/cancel')).toBe(false);
  });

  it('keeps duplicate-risk confirmation after cancelling a legacy unbound uncertain submission and shows non-misleading cancelled copy', async () => {
    mocks.latest = makeSubmission('uncertain', { destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel submission' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/cancel', { method: 'POST' }));
    expect(await screen.findByText('The submission was cancelled')).toBeTruthy();
    expect(screen.getByText(/may already have been accepted by the store/)).toBeTruthy();
    expect(screen.queryByText('No listing was created from this attempt.')).toBeNull();
    expect(mocks.decisionOpen).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Start a new submission' }));

    await waitFor(() => expect(mocks.decisionOpen).toHaveBeenCalledTimes(1));
    expect(mocks.decisionOpen.mock.calls[0][0].description).toMatch(/duplicate listing/);
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
  });

  it('requires duplicate-risk confirmation after reopening a cancelled legacy upload', async () => {
    mocks.latest = makeSubmission('cancelled', {
      destinationUnbound: true,
      destinationUnboundDuplicateRisk: true,
      errorCode: 'upload_outcome_unknown',
    });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText(/may already have been accepted by the store/)).toBeTruthy();
    expect(screen.queryByText('No listing was created from this attempt.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new submission' }));

    await waitFor(() => expect(mocks.decisionOpen).toHaveBeenCalledTimes(1));
    expect(mocks.decisionOpen.mock.calls[0][0].description).toMatch(/duplicate listing/);
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
  });

  it.each([
    ['destination_mismatch', /Cancel it/],
    ['handler_unavailable', /Resume submission/],
  ])('shows legacy failure copy for an unbound %s failure without naming hidden actions', async (errorCode, hiddenAction) => {
    mocks.latest = makeSubmission('failed', { errorCode, destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText(/created before Postmill recorded its store account, so it cannot be resumed or refreshed\. Start a new submission/)).toBeTruthy();
    expect(screen.queryByText(hiddenAction)).toBeNull();
    expect(screen.queryByText(/Reconnect that account/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume submission' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel submission' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start a new submission' })).toBeTruthy();
  });

  it('shows legacy destination copy on reconciliation without naming a hidden cancel action', async () => {
    mocks.latest = makeSubmission('needs_reconciliation', { errorCode: 'destination_mismatch', destinationUnbound: true });
    mocks.submission = mocks.latest;
    renderDialog();

    expect(await screen.findByText(/created before Postmill recorded its store account, so it cannot be resumed or refreshed\. Start a new submission/)).toBeTruthy();
    expect(screen.queryByText(/Cancel it/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel submission' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start a new submission anyway' })).toBeTruthy();
  });

  it('reports cancellation failures without leaving the legacy progress view', async () => {
    mocks.latest = makeSubmission('ready', { destinationUnbound: true });
    mocks.submission = mocks.latest;
    mocks.cancelResponse = response({ message: 'Cancellation is temporarily unavailable' }, false, 400);
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel submission' }));

    expect(await screen.findByText('Cancellation is temporarily unavailable')).toBeTruthy();
    expect(screen.getByText('Original store account not recorded')).toBeTruthy();
  });

  it('offers to resume a submission whose Inngest handler was unavailable', async () => {
    mocks.latest = makeSubmission('failed', { errorCode: 'handler_unavailable' });
    mocks.submission = mocks.latest;
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Resume submission' }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/retry', { method: 'POST' }));
    expect(await screen.findByText('Preparing your design for review')).toBeTruthy();
  });

  it('requires explicit duplicate-risk confirmation for reconciliation', async () => {
    mocks.latest = makeSubmission('needs_reconciliation');
    mocks.decisionOpen.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    renderDialog();
    const action = await screen.findByRole('button', { name: 'Start a new submission anyway' });
    fireEvent.click(action);
    await waitFor(() => expect(mocks.decisionOpen).toHaveBeenCalledTimes(1));
    expect(mocks.decisionOpen.mock.calls[0][0].description).toMatch(/duplicate listing/);
    expect(screen.queryByText('Mock listing form')).toBeNull();
    fireEvent.click(action);
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
  });

  it('refreshes reconciliation status through SWR and reports failures', async () => {
    mocks.latest = makeSubmission('needs_reconciliation');
    mocks.submission = mocks.latest;
    mocks.statusFailures = true;
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh status' }));
    expect(await screen.findByText('The latest status could not be loaded. Check the connection and try again.')).toBeTruthy();
    mocks.statusFailures = false;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(statusCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText('The latest status could not be loaded. Check the connection and try again.')).toBeNull());
  });
});

describe('SellDesignDialog polling and progress', () => {
  it('polls every two seconds for the first minute and then every ten seconds', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    const times = mocks.statusTimes;
    renderDialog();
    await advance(0);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    await advance(4_000);
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (let elapsed = 6_000; elapsed <= 80_000; elapsed += 2_000) await advance(2_000);
    const pollingStarted = times[0];
    for (let index = 1; index < times.length && times[index] <= pollingStarted + 60_000; index += 1) {
      expect(times[index] - times[index - 1]).toBe(2_000);
    }
    const lateIndex = times.findIndex((time) => time > pollingStarted + 60_000);
    expect(times[lateIndex] - times[lateIndex - 1]).toBe(10_000);
    expect(times).toContain(pollingStarted + 60_000);
    expect(times).toContain(pollingStarted + 70_000);
    expect(times).not.toContain(pollingStarted + 62_000);
  });

  it('stops polling as soon as a response becomes cancelled', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    renderDialog();
    await advance(0);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    await advance(0);
    mocks.submission = makeSubmission('cancelled');
    await advance(2_000);
    expect(screen.getByText('The submission was cancelled')).toBeTruthy();
    const count = statusCalls().length;
    await advance(30_000);
    expect(statusCalls()).toHaveLength(count);
  });

  it.each([
    ['awaiting_credits', 'Video-export allowance is needed', {}],
    ['uncertain', 'The upload outcome is uncertain', {}],
    ['ready', 'Reconnect the store to continue', { errorCode: 'pairing_repair_required' }],
  ])('does not poll while %s is waiting for the user', async (status, title, extra) => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission(status, extra);
    mocks.submission = mocks.latest;
    renderDialog();
    await advance(0);
    expect(screen.getByText(title)).toBeTruthy();
    await advance(65_000);
    expect(statusCalls()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Resume submission' })).toBeTruthy();
  });

  it('never polls while the document is hidden', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    renderDialog();
    await advance(0);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    await advance(20_000);
    expect(statusCalls()).toHaveLength(0);
  });

  it('pauses an active poll when the document becomes hidden', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    renderDialog();
    await advance(0);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    await advance(2_000);
    const count = statusCalls().length;
    expect(count).toBeGreaterThan(0);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await advance(20_000);
    expect(statusCalls()).toHaveLength(count);
  });

  it('defers an error retry that fires while hidden until the tab becomes visible again', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    mocks.statusFailures = true;
    renderDialog();
    await advance(0);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await advance(30_000);
    expect(statusCalls()).toHaveLength(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(statusCalls()).toHaveLength(2);
  });

  it('resumes polling after a deferred hidden retry succeeds on visibility restoration', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    mocks.statusFailures = true;
    renderDialog();
    await advance(0);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await advance(5_000);
    expect(statusCalls()).toHaveLength(1);
    mocks.statusFailures = false;
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(statusCalls()).toHaveLength(2);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(3);
    mocks.submission = makeSubmission('cancelled');
    await advance(2_000);
    expect(screen.getByText('The submission was cancelled')).toBeTruthy();
  });

  it('still stops after repeated failures when retries were deferred while hidden', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    mocks.statusFailures = true;
    renderDialog();
    await advance(0);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await advance(10_000);
    expect(statusCalls()).toHaveLength(1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(statusCalls()).toHaveLength(2);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(3);
    expect(screen.getByText(/Automatic status updates stopped after repeated failures/)).toBeTruthy();
    await advance(20_000);
    expect(statusCalls()).toHaveLength(3);
    mocks.statusFailures = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    await advance(0);
    expect(statusCalls()).toHaveLength(4);
    expect(screen.queryByText(/Automatic status updates stopped/)).toBeNull();
  });

  it('shows polling errors, stops after three failures, and retries successfully', async () => {
    vi.useFakeTimers();
    mocks.latest = makeSubmission('queued');
    mocks.submission = mocks.latest;
    mocks.statusFailures = true;
    renderDialog();
    await advance(0);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    await advance(0);
    await advance(2_000);
    await advance(2_000);
    await advance(2_000);
    expect(statusCalls()).toHaveLength(3);
    expect(screen.getByText(/Automatic status updates stopped after repeated failures/)).toBeTruthy();
    await advance(20_000);
    expect(statusCalls()).toHaveLength(3);
    mocks.statusFailures = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry status' }));
    await advance(0);
    expect(statusCalls()).toHaveLength(4);
    expect(screen.queryByText(/Automatic status updates stopped/)).toBeNull();
  });

  it('uses friendly output names, render progress, and temporary-render copy', async () => {
    mocks.latest = makeSubmission('rendering', {
      mode: 'video',
      renders: [{ outputId: 'output-1', status: 'rendering', bytes: 0 }],
    });
    mocks.submission = mocks.latest;
    renderDialog();
    expect(await screen.findByText('Instagram Story')).toBeTruthy();
    expect(screen.getByText('Rendering')).toBeTruthy();
    expect(screen.getByText('0 of 1 formats rendered')).toBeTruthy();
    expect(screen.getByText(/temporary submission renders/)).toBeTruthy();
    expect(screen.getByText(/we'll notify you when it is accepted by the store or fails/)).toBeTruthy();
  });
});

describe('SellDesignDialog recovery and intake', () => {
  it('resumes a waiting submission and reports allowance errors inline', async () => {
    mocks.latest = makeSubmission('awaiting_credits');
    mocks.submission = mocks.latest;
    mocks.resumeResponse = response({ error: 'video_export_allowance' }, false, 400);
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume submission' }));
    expect(await screen.findByText(/allowance is still unavailable/)).toBeTruthy();
    expect(screen.getByText('Video-export allowance is needed')).toBeTruthy();
    mocks.resumeResponse = null;
    fireEvent.click(screen.getByRole('button', { name: 'Resume submission' }));
    await waitFor(() => expect(screen.getByText('Waiting to start')).toBeTruthy());
    expect(mocks.fetch).toHaveBeenCalledWith('/template-store/submissions/submission-1/retry', { method: 'POST' });
  });

  it('shows a specific resume error when pairing still needs repair', async () => {
    mocks.latest = makeSubmission('ready', { errorCode: 'pairing_repair_required' });
    mocks.submission = mocks.latest;
    mocks.resumeResponse = response({ error: 'pairing_repair_required' }, false, 400);
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume submission' }));
    expect(await screen.findByText('Reconnect Postmill Templates in Settings, then resume this submission.')).toBeTruthy();
  });

  it('keeps save failures inline and continues after a successful save', async () => {
    state.isDirty = true;
    const saveDesign = vi.fn().mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      state.isDirty = false;
      return true;
    });
    renderDialog({ saveDesign });
    fireEvent.click(await screen.findByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByText(/The design could not be saved/)).toBeTruthy();
    expect(mocks.fetch.mock.calls.some(([, init]: any[]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(saveDesign).toHaveBeenCalledTimes(2);
  });

  it('treats a valid empty latest response as no existing submission', async () => {
    mocks.emptyLatest = true;
    renderDialog();
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(screen.queryByText('Selling is unavailable right now')).toBeNull();
  });

  it('passes the shared preflight and dirty callback unchanged and shows job readiness', async () => {
    mocks.preflight = { ...makePreflight(), jobReady: false, jobError: 'Selling requires Inngest' };
    const { onDirtyChange } = renderDialog();
    expect(await screen.findByText('This design is not ready to submit yet.')).toBeTruthy();
    expect(screen.getByText(/background job system \(Inngest\), which is disabled/)).toBeTruthy();
    expect(screen.queryByText('Selling requires Inngest')).toBeNull();
    const props = mocks.captureForm.mock.calls.at(-1)?.[0];
    expect(props.preflight).toEqual(mocks.preflight);
    expect(props.onDirtyChange).toBe(onDirtyChange);
  });

  it.each([
    ['Selling requires Inngest', /background job system \(Inngest\), which is disabled on this install/],
    ['Inngest is not ready', /background job system \(Inngest\) is not ready yet/],
    ['Inngest health is unavailable', /background job system \(Inngest\) health could not be checked/],
  ])('localizes the known job-readiness error %s', async (jobError, localized) => {
    mocks.preflight = { ...makePreflight(), jobReady: false, jobError };
    renderDialog();
    expect(await screen.findByText(localized)).toBeTruthy();
    expect(screen.queryByText(jobError)).toBeNull();
  });

  it('uses a localized fallback for unknown job-readiness errors', async () => {
    mocks.preflight = { ...makePreflight(), jobReady: false, jobError: 'A linked image is missing.' };
    renderDialog();
    expect(await screen.findByText(/readiness check reported a problem/)).toBeTruthy();
    expect(screen.queryByText('A linked image is missing.')).toBeNull();
  });

  it('shows pairing errors and starts pairing from the real dialog', async () => {
    mocks.status.data = { ...connectedStatus(), pairing: null };
    mocks.pairing.error = 'start_failed';
    renderDialog();
    expect(await screen.findByText('The store could not start pairing. Check that it is reachable and try again.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Connect Postmill Templates' }));
    expect(mocks.pairing.start).toHaveBeenCalledWith(expect.stringContaining('/'));
  });

  it('shows denied or cancelled pairing feedback', async () => {
    mocks.status.data = { ...connectedStatus(), pairing: null };
    mocks.pairing.error = 'cancelled';
    renderDialog();
    expect(await screen.findByText(/The store connection was not approved or the pairing window closed/)).toBeTruthy();
  });
});

describe('SellDesignDialog server state', () => {
  it('shows the server status when reopened after a submission created in this dialog moved on', async () => {
    vi.useFakeTimers();
    const cache = new Map();
    const open = () => render(
      <SWRConfig value={{ provider: () => cache }}>
        <SellDesignDialog store={store} saveDesign={vi.fn().mockResolvedValue(true)} onClose={vi.fn()} />
      </SWRConfig>
    );
    mocks.submission = makeSubmission('processing');
    const first = open();
    await advance(50);
    await act(async () => { mocks.captureForm.mock.calls.at(-1)![0].onSubmitted(makeSubmission('queued')); });
    await advance(2500);
    expect(screen.getByText('Preparing your design for review')).toBeTruthy();
    first.unmount();

    mocks.latest = makeSubmission('pending_review');
    mocks.submission = makeSubmission('pending_review');
    open();
    await advance(5000);
    expect(screen.getByText('Your design is pending review')).toBeTruthy();
  });

  it('shows the current state when a resume is refused because the submission already moved on', async () => {
    mocks.latest = makeSubmission('uncertain', { errorCode: 'upload_outcome_unknown' });
    mocks.submission = makeSubmission('pending_review');
    mocks.resumeResponse = response({ message: 'Create a new intent after a terminal refusal' }, false, 400);
    renderDialog();
    fireEvent.click(await screen.findByText('Resume submission'));
    expect(await screen.findByText('Your design is pending review')).toBeTruthy();
    expect(screen.queryByText('Create a new intent after a terminal refusal')).toBeNull();
  });

  it('keeps showing the refusal when the submission has not moved on', async () => {
    mocks.latest = makeSubmission('uncertain', { errorCode: 'upload_outcome_unknown' });
    mocks.submission = makeSubmission('uncertain', { errorCode: 'upload_outcome_unknown' });
    mocks.resumeResponse = response({ message: 'Upload already in flight' }, false, 400);
    renderDialog();
    fireEvent.click(await screen.findByText('Resume submission'));
    expect(await screen.findByText('Upload already in flight')).toBeTruthy();
    expect(screen.getByText('The upload outcome is uncertain')).toBeTruthy();
  });

  it('keeps form entries when the design becomes dirty and clean again', async () => {
    const { rerenderDialog } = renderDialog();
    fireEvent.change(await screen.findByLabelText('Mock entry'), { target: { value: 'Summer launch' } });
    state.isDirty = true;
    rerenderDialog();
    expect(screen.getByText('Save this version before selling')).toBeTruthy();
    expect((screen.getByLabelText('Mock entry') as HTMLInputElement).value).toBe('Summer launch');
    state.isDirty = false;
    rerenderDialog();
    expect(screen.queryByText('Save this version before selling')).toBeNull();
    expect((screen.getByLabelText('Mock entry') as HTMLInputElement).value).toBe('Summer launch');
  });

  it('shows an existing submission instead of the save screen while the design is dirty', async () => {
    state.isDirty = true;
    mocks.latest = makeSubmission('pending_review');
    mocks.submission = mocks.latest;
    renderDialog();
    expect(await screen.findByText('Your design is pending review')).toBeTruthy();
    expect(screen.queryByText('Save this version before selling')).toBeNull();
  });

  it('re-reads the design readiness once a dirty design is saved', async () => {
    state.isDirty = true;
    const saveDesign = vi.fn(async () => {
      state.isDirty = false;
      mocks.preflight = { ...makePreflight(), docVersion: 18 };
      return true;
    });
    const { rerenderDialog } = renderDialog({ saveDesign });
    expect(await screen.findByText('Save this version before selling')).toBeTruthy();
    await waitFor(() => expect(mocks.captureForm.mock.calls.at(-1)?.[0].preflight.docVersion).toBe(17));

    fireEvent.click(screen.getByText('Save and continue'));
    await waitFor(() => expect(saveDesign).toHaveBeenCalled());
    rerenderDialog();
    await waitFor(() => expect(mocks.captureForm.mock.calls.at(-1)![0].preflight.docVersion).toBe(18));
    expect(screen.queryByText('Save this version before selling')).toBeNull();
  });
});

describe('SellDesignDialog initial load failures', () => {
  it.each([
    ['options', 'The store listing options could not be loaded. Check the connection and try again.'],
    ['latest', 'The latest submission could not be loaded. Retry to avoid missing an existing attempt.'],
    ['preflight', 'The design readiness check could not be loaded. Retry before creating a submission.'],
  ])('shows the initial %s failure and recovers through Try again', async (resource, message) => {
    (mocks as any)[`${resource}Failures`] = true;
    renderDialog();
    expect(await screen.findByText('Selling is unavailable right now')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText('Mock listing form')).toBeNull();
    (mocks as any)[`${resource}Failures`] = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
    expect(screen.queryByText('Selling is unavailable right now')).toBeNull();
  });

  it('shows the initial status failure and recovers through Try again', async () => {
    mocks.status.error = new Error('down');
    mocks.status.data = undefined;
    renderDialog();
    expect(await screen.findByText('The store connection could not be read. Try again from the Export menu.')).toBeTruthy();
    mocks.status.error = null;
    mocks.status.data = connectedStatus();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(mocks.status.mutate).toHaveBeenCalled());
    expect(await screen.findByText('Mock listing form')).toBeTruthy();
  });
});

describe('SellDesignDialog preview localization', () => {
  it('localizes the preview placeholder, video mode, and singular format', async () => {
    renderDialog();
    expect(await screen.findByText('Design preview')).toBeTruthy();
    expect(screen.getByText('Video design · 1 format')).toBeTruthy();
  });

  it('localizes image mode and plural formats', async () => {
    state.doc = {
      mode: 'image',
      outputs: [
        { id: 'output-1', name: 'Square', width: 1080, height: 1080, children: [] },
        { id: 'output-2', name: 'Portrait', width: 1080, height: 1350, children: [] },
      ],
    };
    renderDialog();
    expect(await screen.findByText('Design preview')).toBeTruthy();
    expect(screen.getByText('Image design · 2 formats')).toBeTruthy();
  });
});
