import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DesignerAssistantPanel } from './designer-assistant-panel';
import { createDesignerStore } from '../designer.store';
import { captureDesignerSuggestionScope } from './designer-assistant-actions';

const fetchMock = vi.hoisted(() => vi.fn());
const ensureFontLoaded = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('../fonts', () => ({ ensureFontLoaded }));

const setup = () => {
  const store = createDesignerStore();
  store.getState().addElement({
    id: 'text-1', type: 'text', text: 'Old headline', x: 0, y: 0, width: 400, height: 100,
    rotation: 0, opacity: 1, locked: false, hidden: false,
    richText: [{ text: 'Old headline', fontWeight: 700 }],
  });
  store.getState().setSelectedIds(['text-1']);
  return store;
};

const renderPanel = (store: ReturnType<typeof createDesignerStore>) => render(
  <DesignerAssistantPanel
    store={store}
    selectedElementId="text-1"
    selectedText="Old headline"
    context={{ type: 'text', text: 'Old headline' }}
  />
);

describe('DesignerAssistantPanel', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    ensureFontLoaded.mockClear();
  });

  it('generates copy and applies the selected alternative with fresh text state', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ variants: ['New headline', 'Another option', 'Third option'] }),
    });
    renderPanel(store);
    fireEvent.change(screen.getByRole('textbox', { name: 'Design brief' }), {
      target: { value: 'Holiday sale' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate copy' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Apply text' }))[0]);

    const selected = (store.getState().doc.outputs[0] as any).children[0];
    expect(selected.text).toBe('New headline');
    expect(selected.richText).toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('/media/designer-assistant/copy');
  });

  it('applies only whitelisted font/color suggestions', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        suggestions: [{
          category: 'font',
          title: 'Use a serif headline',
          rationale: 'Improve seasonal contrast',
          style: { fontFamily: 'Georgia', fill: '#123456' },
        }],
      }),
    });
    renderPanel(store);
    fireEvent.click(screen.getByRole('button', { name: 'Smart suggestions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply style' }));

    expect((store.getState().doc.outputs[0] as any).children[0]).toMatchObject({
      fontFamily: 'Georgia',
      fill: '#123456',
    });
    expect(ensureFontLoaded).toHaveBeenCalledWith('Georgia');
    expect(fetchMock.mock.calls[0][0]).toBe('/media/designer-assistant/suggestions');
  });

  it('sends bounded selection context and applies a semantic layout action', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        suggestions: [{
          category: 'layout',
          title: 'Center the headline',
          rationale: 'Balance the canvas.',
          action: { type: 'align', position: 'center' },
        }],
      }),
    });
    renderPanel(store);
    fireEvent.click(screen.getByRole('button', { name: 'Smart suggestions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply layout' }));

    const output = store.getState().doc.outputs[0];
    expect((output as any).children[0].x).toBe(Math.round((output.width - 400) / 2));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).context).toMatchObject({
      mode: 'image',
      selection: [{ type: 'text', x: 0, y: 0, width: 400, height: 100 }],
    });
  });

  it('disables an action after its originating selection becomes stale', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        suggestions: [{
          category: 'layout',
          title: 'Center the headline',
          rationale: 'Balance the canvas.',
          action: { type: 'align', position: 'center' },
        }],
      }),
    });
    renderPanel(store);
    fireEvent.click(screen.getByRole('button', { name: 'Smart suggestions' }));
    const button = await screen.findByRole('button', { name: 'Apply layout' });

    act(() => store.getState().setSelectedIds([]));

    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('The selection changed. Run Smart suggestions again.')).toBeTruthy();
    expect((store.getState().doc.outputs[0] as any).children[0].x).toBe(0);
  });

  it('restores suggestions per layer without another request', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        suggestions: [{
          category: 'color',
          title: 'Use the brand accent',
          rationale: 'Keep the layer on brand.',
          style: { fill: '#123456' },
        }],
      }),
    });

    const first = renderPanel(store);
    fireEvent.click(screen.getByRole('button', { name: 'Smart suggestions' }));
    expect(await screen.findByText('Use the brand accent')).toBeTruthy();
    first.unmount();

    renderPanel(store);
    expect(screen.getByText('Use the brand accent')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => store.getState().reset());
    expect(store.getState().assistantSuggestions).toEqual({});
    expect(JSON.stringify(store.getState().doc)).not.toContain('assistantSuggestions');
  });

  it('shows the localized rate-limit notice when the assistant request is throttled', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
    });
    renderPanel(store);
    fireEvent.change(screen.getByRole('textbox', { name: 'Design brief' }), {
      target: { value: 'Holiday sale' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate copy' }));

    const error = await screen.findByRole('alert');
    expect(error.textContent).toMatch(/too many requests/i);
    expect(error.textContent).not.toContain('ThrottlerException');
  });

  it('keeps a specific 429 reason instead of the generic notice', async () => {
    const store = setup();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'Copy provider is rate limited' }),
    });
    renderPanel(store);
    fireEvent.change(screen.getByRole('textbox', { name: 'Design brief' }), {
      target: { value: 'Holiday sale' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Generate copy' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Copy provider is rate limited');
  });

  it('replaces only the regenerated layer cache entry', () => {
    const store = setup();
    const scope = captureDesignerSuggestionScope(store);
    act(() => {
      store.getState().setAssistantSuggestions('text-1', {
        scope,
        suggestions: [{ category: 'color', title: 'First', rationale: 'One' }],
      });
      store.getState().setAssistantSuggestions('text-2', {
        scope,
        suggestions: [{ category: 'color', title: 'Second', rationale: 'Two' }],
      });
    });

    act(() => store.getState().setAssistantSuggestions('text-1', {
      scope,
      suggestions: [{ category: 'color', title: 'Regenerated', rationale: 'Fresh' }],
    }));

    expect(store.getState().assistantSuggestions['text-1'].suggestions[0].title).toBe('Regenerated');
    expect(store.getState().assistantSuggestions['text-2'].suggestions[0].title).toBe('Second');
  });
});
