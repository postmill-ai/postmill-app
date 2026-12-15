'use client';

import { FC, useCallback, useState } from 'react';
import { ReactTags } from 'react-tag-autocomplete';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
export const DevtoTags: FC<{
  name: string;
  label: string;
  onChange: (event: {
    target: {
      value: any[];
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, label } = props;
  const form = useSettings();
  const {
    items: tags,
    error,
    loading,
    reload,
  } = useProviderFunctionList('tags');
  const { getValues } = useSettings();
  const [tagValue, setTagValue] = useState<any[]>(
    () => getValues()[props.name] || [],
  );
  const onDelete = useCallback(
    (tagIndex: number) => {
      const modify = tagValue.filter((_, i) => i !== tagIndex);
      setTagValue(modify);
      form.setValue(name, modify);
    },
    [tagValue, name, form],
  );
  const onAddition = useCallback(
    (newTag: any) => {
      if (tagValue.length >= 4) {
        return;
      }
      const modify = [...tagValue, newTag];
      setTagValue(modify);
      form.setValue(name, modify);
    },
    [tagValue, name, form],
  );
  if (error) {
    return (
      <ProviderFunctionError
        error={error}
        onRetry={reload}
        retrying={loading}
      />
    );
  }
  if (!tags.length) {
    return null;
  }
  return (
    <div>
      <div className={`text-[14px] mb-[6px]`}>{label}</div>
      <ReactTags
        suggestions={tags}
        selected={tagValue}
        onAdd={onAddition}
        onDelete={onDelete}
      />
    </div>
  );
};
