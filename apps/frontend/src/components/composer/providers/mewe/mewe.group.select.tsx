'use client';

import { FC, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Select } from '@postmill-ai/react/form/select';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const MeweGroupSelect: FC<{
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
    items: groups,
    error,
    loading,
    reload,
  } = useProviderFunctionList('groups');
  const { getValues } = useSettings();
  const [currentGroup, setCurrentGroup] = useState<string | undefined>(
    () => getValues()[props.name],
  );

  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentGroup(event.target.value);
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
  if (!groups.length) {
    return null;
  }

  return (
    <Select
      name={name}
      label={t('select_group', 'Select Group')}
      onChange={onChangeInner}
      value={currentGroup}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {groups.map((group: any) => (
        <option key={group.id} value={group.id}>
          {group.name}
        </option>
      ))}
    </Select>
  );
};
