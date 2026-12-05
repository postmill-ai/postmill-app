import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignFormatAttachment } from './design-format-attachment';
import { useLaunchStore } from './store';

const openModal = vi.fn();
let responseData: any;

vi.mock('./use-design-exported-formats', () => ({
  useDesignExportedFormats: () => ({ data: responseData }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replace(`{{${key}}}`, String(value)),
      fallback,
    ),
}));

const catalog = {
  design: { id: 'design-1', name: 'Launch' },
  sourceFileId: 'file-ig',
  sourceOutputId: 'ig',
  formats: [
    {
      outputId: 'ig', formatId: 'ig-portrait', name: 'IG Portrait', width: 1080, height: 1350,
      provider: 'instagram', category: 'social', file: { id: 'file-ig', path: '/ig.png' },
    },
    {
      outputId: 'fb', formatId: 'fb-post', name: 'Facebook Post', width: 1200, height: 630,
      provider: 'facebook', category: 'social', file: { id: 'file-fb', path: '/fb.png' },
    },
  ],
};

const channels = [
  { id: 'ig-channel', identifier: 'instagram', name: 'Instagram' },
  { id: 'fb-channel', identifier: 'facebook', name: 'Facebook' },
  { id: 'li-channel', identifier: 'linkedin-page', name: 'LinkedIn' },
] as any[];

describe('DesignFormatAttachment', () => {
  beforeEach(() => {
    responseData = catalog;
    openModal.mockReset();
    useLaunchStore.getState().reset();
    channels.forEach((channel) => useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {}));
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('shows same-design mappings, uncropped ratio previews, and missing-format guidance', () => {
    const onRemove = vi.fn();
    render(<DesignFormatAttachment valueId="value-1" media={{ id: 'file-ig', path: '/ig.png' }} onRemove={onRemove} />);

    expect(screen.getByText('Postmill design')).toBeTruthy();
    expect(screen.getByText('Launch')).toBeTruthy();
    expect(screen.getByText('Instagram → IG Portrait')).toBeTruthy();
    expect(screen.getByText('Facebook → Facebook Post')).toBeTruthy();
    expect(screen.getByText('LinkedIn has no format yet in this design.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add LinkedIn format' }).getAttribute('href'))
      .toBe('/media/designer?designId=design-1');

    const preview = screen.getByAltText('IG Portrait');
    expect(preview.className).toContain('object-contain');
    expect(preview.parentElement?.style.aspectRatio).toBe('1080/1350');

    fireEvent.click(screen.getAllByRole('button', { name: 'Change format' })[0]);
    expect(openModal).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Remove design' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it('renders nothing for media without design provenance', () => {
    responseData = { design: null, sourceFileId: 'plain', sourceOutputId: null, formats: [] };
    const { container } = render(
      <DesignFormatAttachment valueId="value-1" media={{ id: 'plain', path: '/plain.png' }} onRemove={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });
});
