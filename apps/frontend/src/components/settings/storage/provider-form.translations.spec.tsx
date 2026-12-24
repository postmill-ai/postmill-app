import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import React from 'react';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/selector/campaign-selector', () => ({
  CampaignSelector: (): null => null,
}));

// Resolve labels from the real English catalog instead of returning the spec
// fallback, so this spec catches catalog/spec disagreements (KAN-1559).
vi.mock('@postmill-ai/react/translation/get.transation.service.client', async () => {
  const en = (await import('@postmill-ai/react/translation/locales/en/translation.json'))
    .default as Record<string, string>;
  return {
    useT: () => (key: string, fallback: string) => en[key] ?? fallback,
  };
});

import { ProviderFormModal } from './provider-form.modal';

const EXPECTED_ENDPOINT_LABELS: Record<string, string> = {
  ar: 'نقطة نهاية مخصصة',
  de: 'Benutzerdefinierter Endpunkt',
  en: 'Custom Endpoint',
  es: 'Punto de conexión personalizado',
  fr: 'Point de terminaison personnalisé',
  id: 'Endpoint kustom',
  it: 'Endpoint personalizzato',
  ja: 'カスタムエンドポイント',
  ko: '사용자 지정 엔드포인트',
  nl: 'Aangepast endpoint',
  pl: 'Własny endpoint',
  pt: 'Endpoint personalizado',
  ru: 'Пользовательский эндпоинт',
  tr: 'Özel Uç Nokta',
  vi: 'Điểm cuối tùy chỉnh',
  zh: '自定义端点',
};

const catalogs = import.meta.glob<Record<string, string>>(
  '../../../../../../libraries/react-shared-libraries/src/translation/locales/*/translation.json',
  { eager: true, import: 'default' }
);

describe('provider_field_endpoint catalogs (Cloudflare R2)', () => {
  it('localizes the endpoint label without an optional marker in all 16 catalogs', () => {
    expect(Object.keys(catalogs)).toHaveLength(16);

    for (const [path, catalog] of Object.entries(catalogs)) {
      const locale = path.split('/').slice(-2)[0];
      expect(catalog.provider_field_endpoint, locale).toBe(
        EXPECTED_ENDPOINT_LABELS[locale]
      );
    }
  });

  it('renders the R2 endpoint label without "(optional)" and keeps the required marker', () => {
    render(
      <ProviderFormModal onClose={() => {}} onSaved={() => {}} presetType="CLOUDFLARE_R2" />
    );

    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === 'LABEL' && element.textContent === 'Custom Endpoint*'
      )
    ).toBeTruthy();
    expect(screen.queryByText(/Custom Endpoint \(optional\)/)).toBeNull();
  });
});
