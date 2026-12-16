'use client';

import { FC, useMemo, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Select } from '@postmill-ai/react/form/select';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

const SkoolLabelSelectInner: FC<{
  name: string;
  groupId: string;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, groupId } = props;
  const t = useT();
  const data = useMemo(() => ({ id: groupId }), [groupId]);
  const {
    items: labels,
    error,
    loading,
    reload,
  } = useProviderFunctionList('label', { data });
  const { getValues } = useSettings();
  const [currentLabel, setCurrentLabel] = useState<string | undefined>(
    () => getValues()[name],
  );
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentLabel(event.target.value);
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
  if (!labels.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label={t('select_label', 'Select Label')}
      onChange={onChangeInner}
      value={currentLabel}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {labels.map((label: any) => (
        <option key={label.id} value={label.id}>
          {label.name}
        </option>
      ))}
    </Select>
  );
};

export const SkoolLabelSelect: FC<{
  name: string;
  groupId: string | undefined;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  // Remount the inner selector whenever the parent group changes so labels and
  // the current value reset without effect-derived setState.
  if (!props.groupId) {
    return null;
  }
  return (
    <SkoolLabelSelectInner
      key={props.groupId}
      {...props}
      groupId={props.groupId}
    />
  );
};
