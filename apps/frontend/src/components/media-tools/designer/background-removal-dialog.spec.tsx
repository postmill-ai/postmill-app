import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BackgroundRemovalDialog } from './background-removal-dialog';
import { DEFAULT_STICKER_SETTINGS } from './sticker-preset';
import { probeImageNaturalSize } from './elements';

const brandKit = vi.hoisted(() => ({
  activeBrand: null as any,
  refreshBrands: vi.fn(async () => []),
}));
const access = vi.hoisted(() => ({ canManage: true }));
const tMock = vi.hoisted(() => vi.fn((_key: string, fallback: string) => fallback));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => tMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => access.canManage }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('./brand-kit-context', () => ({ useBrandKit: () => brandKit }));
vi.mock('./elements', () => ({
  probeImageNaturalSize: vi.fn(async () => ({ width: 100, height: 80 })),
  useLoadedImage: (src?: string) => ({
    src: src?.endsWith('.tif') ? 'blob:proxied-tiff' : src,
  }),
}));
vi.mock('./sticker-preview', () => ({
  StickerPreview: ({ settings }: { settings: Record<string, unknown> }) => (
    <div data-testid="sticker-preview">{JSON.stringify(settings)}</div>
  ),
}));
vi.mock('./controls', () => ({
  ColorSwatch: ({ onChange }: { onChange: (color: string) => void }) => (
    <button onClick={() => onChange('#112233')}>Outline colour</button>
  ),
  Slider: ({ onChange }: { onChange: (value: number) => void }) => (
    <button onClick={() => onChange(24)}>Thickness</button>
  ),
  SegmentedControl: ({ value, options, onChange }: {
    value: string;
    options: Array<{ value: string; label: string }>;
    onChange: (value: string) => void;
  }) => options.map((option) => (
    <button key={option.value} role="radio" aria-checked={value === option.value} onClick={() => onChange(option.value)}>
      {option.label}
    </button>
  )),
}));
vi.mock('@postmill-ai/react/form/slider', () => ({
  Slider: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <button role="switch" aria-checked={value === 'on'} onClick={() => onChange(value === 'on' ? 'off' : 'on')}>Shadow</button>
  ),
}));

const renderDialog = (withSticker = true) => {
  const onApply = vi.fn();
  const onSaveSticker = vi.fn();
  const onCancel = vi.fn();
  render(
    <BackgroundRemovalDialog
      originalUrl="/before.png"
      asset={{ url: '/cutout.png', naturalWidth: 100, naturalHeight: 80 }}
      onApply={onApply}
      {...(withSticker ? { onSaveSticker } : {})}
      onCancel={onCancel}
    />
  );
  return { onApply, onSaveSticker, onCancel };
};

describe('BackgroundRemovalDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    access.canManage = true;
    brandKit.activeBrand = {
      id: 'brand-1', name: 'Acme', palette: ['#112233'], assets: [], enforcement: { enabled: false },
    };
  });

  it('defaults to preserving the existing crop, fit and focal geometry', () => {
    const { onApply } = renderDialog();

    expect(screen.getByRole('radio', { name: 'Keep manual geometry' })).toHaveProperty('checked', true);
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    expect(onApply).toHaveBeenCalledWith('manual', undefined);
  });

  it('renders the proxied source in the Before preview for a TIFF', () => {
    render(
      <BackgroundRemovalDialog
        originalUrl="/uploads/scan.tif"
        asset={{ url: '/cutout.png', naturalWidth: 100, naturalHeight: 80 }}
        onApply={vi.fn()}
        onCancel={vi.fn()}
      />
    );

    expect(screen.getByAltText('Before').getAttribute('src')).toBe('blob:proxied-tiff');
  });

  it('adds the default editable sticker in two clicks', () => {
    const { onApply } = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to design' }));

    expect(onApply).toHaveBeenCalledWith('manual', DEFAULT_STICKER_SETTINGS);
  });

  it('keeps control changes transient until Add to design', () => {
    const { onApply } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thickness' }));
    fireEvent.click(screen.getByRole('button', { name: 'Outline colour' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Shadow' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Circle' }));

    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByTestId('sticker-preview').textContent).toContain('"thickness":24');
    fireEvent.click(screen.getByRole('button', { name: 'Add to design' }));
    expect(onApply).toHaveBeenCalledWith('manual', {
      color: '#112233', thickness: 24, shadow: true, shape: 'circle',
    });
  });

  it('returns to review on Cancel without applying', () => {
    const { onApply } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onApply).not.toHaveBeenCalled();
  });

  it('saves to the active brand and refreshes the shared cache', async () => {
    const { onSaveSticker, onCancel } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as sticker' }));

    await waitFor(() => expect(onCancel).toHaveBeenCalled());
    expect(onSaveSticker).toHaveBeenCalledWith(DEFAULT_STICKER_SETTINGS, brandKit.activeBrand);
    expect(brandKit.refreshBrands).toHaveBeenCalled();
  });

  it('keeps the ordinary review path when sticker editing is unsupported', () => {
    const { onApply } = renderDialog(false);

    expect(screen.queryByRole('button', { name: 'Turn into sticker' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Apply result' }));
    expect(onApply).toHaveBeenCalledWith('manual', undefined);
  });

  it('allows Add to design but not library save in General Mode', () => {
    brandKit.activeBrand = null;
    const { onApply } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));

    expect(screen.getByRole('button', { name: 'Save as sticker' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Add to design' }));
    expect(onApply).toHaveBeenCalled();
  });

  it('uses the sticker-specific preview unavailable key', async () => {
    tMock.mockClear();
    vi.mocked(probeImageNaturalSize).mockResolvedValueOnce(null);
    render(
      <BackgroundRemovalDialog
        originalUrl="/before.png"
        asset={{ url: '/cutout.png' }}
        onApply={vi.fn()}
        onSaveSticker={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Turn into sticker' }));

    await waitFor(() => expect(tMock).toHaveBeenCalledWith('designer_sticker_preview_unavailable', 'Preview unavailable'));
  });
});
