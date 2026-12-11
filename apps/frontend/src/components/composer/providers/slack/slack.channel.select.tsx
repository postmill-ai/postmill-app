'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import {
  IntegrationFunctionError,
  useCustomProviderFunction,
} from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { usePostRecovery } from '@postmill-ai/frontend/components/launches/helpers/use.post.recovery';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { Select } from '@postmill-ai/react/form/select';
import { Button } from '@postmill-ai/react/form/button';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

type Publication = { id: string; name: string };

export const SlackChannelSelect: FC<{
  name: string;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name } = props;
  const t = useT();
  const { get } = useCustomProviderFunction();
  const { integration } = useIntegration();
  const { reconnectChannel, reconnectingChannelId } = usePostRecovery();
  const [publications, setPublications] = useState<Publication[]>([]);
  const [error, setError] = useState<IntegrationFunctionError | null>(null);
  const [loading, setLoading] = useState(true);
  const { getValues } = useSettings();
  const [currentMedia, setCurrentMedia] = useState<string | undefined>(
    () => getValues()[props.name]
  );
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentMedia(event.target.value);
    onChange(event);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await get('channels');
      setPublications(Array.isArray(data) ? data : []);
      setError(null);
    } catch (err) {
      setPublications([]);
      setError(
        err instanceof IntegrationFunctionError
          ? err
          : new IntegrationFunctionError('Failed to fetch')
      );
    } finally {
      setLoading(false);
    }
  }, [get]);

  useEffect(() => {
    load();
  }, [load]);

  const reconnect = useCallback(() => {
    if (!integration) {
      return;
    }
    reconnectChannel({
      id: integration.id,
      providerIdentifier: integration.identifier,
      providerConfigId: (integration as { providerConfigId?: string | null })
        .providerConfigId,
    });
  }, [integration, reconnectChannel]);

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-[8px] border border-newTableBorder bg-newTableHeader p-[10px]"
      >
        <p className="text-[12px] text-dangerText">
          {error.reason === 'provider' && error.detail
            ? error.detail
            : t(
                'slack_channels_load_failed',
                'Could not load Slack channels. Please try again.'
              )}
        </p>
        <div className="mt-[8px] flex flex-wrap gap-[8px]">
          <Button size="compact" secondary onClick={load} loading={loading}>
            {t('try_again', 'Try again')}
          </Button>
          {error.reconnect && integration && (
            <Button
              size="compact"
              secondary
              onClick={reconnect}
              loading={reconnectingChannelId === integration.id}
            >
              {t('reconnect_channel', 'Reconnect channel')}
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (!publications.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label={t('select_channel', 'Select Channel')}
      onChange={onChangeInner}
      value={currentMedia}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {publications.map((publication) => (
        <option key={publication.id} value={publication.id}>
          {publication.name}
        </option>
      ))}
    </Select>
  );
};
