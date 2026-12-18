'use client';

import { FC, useState } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { CustomVariables } from '@postmill-ai/frontend/components/launches/add.provider.component';
import { buildReconnectUrl } from '@postmill-ai/frontend/components/launches/helpers/reconnect-url';

export interface ReconnectField {
  key: string;
  label: string;
  defaultValue?: string;
  validation: string;
  type: 'text' | 'password';
}

interface ReconnectButtonProps {
  integrationId: string;
  identifier: string;
  providerConfigId?: string | null;
  customFields?: ReconnectField[];
}

export const ReconnectButton: FC<ReconnectButtonProps> = ({
  integrationId,
  identifier,
  providerConfigId,
  customFields,
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const modals = useModals();
  const [busy, setBusy] = useState(false);

  const reconnect = async () => {
    if (customFields?.length) {
      modals.openModal({
        title: t('analytics_health_reconnect', 'Reconnect'),
        children: (
          <CustomVariables
            identifier={identifier}
            integrationId={integrationId}
            config={providerConfigId || undefined}
            variables={customFields}
            gotoUrl={(url) => window.location.assign(url)}
          />
        ),
      });
      return;
    }

    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch(
        buildReconnectUrl({
          providerIdentifier: identifier,
          integrationId,
          providerConfigId,
        })
      );
      const data = (await res.json().catch(() => null)) as
        | { url?: string; err?: boolean }
        | null;
      if (!res.ok || !data?.url || data.err) throw new Error('Reconnect failed');
      window.location.assign(data.url);
    } catch {
      toaster.show(
        t(
          'analytics_health_reconnect_failed',
          'Could not start reconnecting this channel. Try again.'
        ),
        'warning'
      );
      setBusy(false);
    }
  };

  return (
    <Button
      secondary
      loading={busy}
      onClick={reconnect}
      className="h-[36px] shrink-0 px-[12px] text-[12px]"
    >
      {t('analytics_health_reconnect', 'Reconnect')}
    </Button>
  );
};
