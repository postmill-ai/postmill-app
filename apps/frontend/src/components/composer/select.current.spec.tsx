import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SelectCurrent } from './select.current';

const h = vi.hoisted(() => ({
  decisionOpen: vi.fn(),
  state: {} as any,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: h.decisionOpen }),
  useModals: () => ({}),
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: any) => selector(h.state),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
}));

vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  GlobalIcon: () => null,
}));

describe('SelectCurrent channel removal confirmation', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    h.decisionOpen = vi.fn().mockResolvedValue(false);
    const integration = { id: 'x-1', identifier: 'x', name: 'X account' };
    h.state = {
      selectedIntegrations: [{ integration }],
      addOrRemoveSelectedIntegration: vi.fn(),
      current: 'global',
      setCurrent: vi.fn(),
      locked: false,
      setHide: vi.fn(),
      internal: [],
    };
  });

  it('uses specific labels and destructive approval styling', async () => {
    render(<SelectCurrent />);

    fireEvent.click(screen.getByRole('button', { name: 'X', exact: true }));

    await waitFor(() =>
      expect(h.decisionOpen).toHaveBeenCalledWith({
        title: 'Remove Social Account',
        description: 'Are you sure you want to remove this social from scheduling?',
        approveLabel: 'Remove',
        cancelLabel: 'Cancel',
        approveDanger: true,
      })
    );
  });
});
