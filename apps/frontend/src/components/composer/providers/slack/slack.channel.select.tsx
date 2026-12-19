'use client';

import { FC, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Select } from '@postmill-ai/react/form/select';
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
  const {
    items: publications,
    error,
    loading,
    reload,
  } = useProviderFunctionList<Publication>('channels');
  const { getValues } = useSettings();
  const [currentMedia, setCurrentMedia] = useState<string | undefined>(
    () => getValues()[props.name],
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

  if (error) {
    return (
      <ProviderFunctionError
        error={error}
        onRetry={reload}
        retrying={loading}
      />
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
