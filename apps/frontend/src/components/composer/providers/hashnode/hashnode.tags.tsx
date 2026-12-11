'use client';

import { FC, useCallback, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { ReactTags } from 'react-tag-autocomplete';

export const HashnodeTags: FC<{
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
  const {
    items: tags,
    error,
    loading,
    reload,
  } = useProviderFunctionList('tags');
  const { getValues, formState: form } = useSettings();
  const [tagValue, setTagValue] = useState<any[]>(
    () => getValues()[props.name] || [],
  );
  const onDelete = useCallback(
    (tagIndex: number) => {
      const modify = tagValue.filter((_, i) => i !== tagIndex);
      setTagValue(modify);
      onChange({
        target: {
          value: modify,
          name,
        },
      });
    },
    [tagValue, name, onChange],
  );
  const onAddition = useCallback(
    (newTag: any) => {
      if (tagValue.length >= 4) {
        return;
      }
      const modify = [...tagValue, newTag];
      setTagValue(modify);
      onChange({
        target: {
          value: modify,
          name,
        },
      });
    },
    [tagValue, name, onChange],
  );
  const err =
    form && form.errors[props?.name!]
      ? (form?.errors?.[props?.name!]?.message as string)
      : undefined;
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
        suggestions={tags || []}
        selected={tagValue || []}
        onAdd={onAddition}
        onDelete={onDelete}
      />
      <div className="text-dangerText text-[12px]">{err || <>&nbsp;</>}</div>
    </div>
  );
};
