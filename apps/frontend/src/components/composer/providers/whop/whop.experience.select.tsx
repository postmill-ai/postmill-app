'use client';

import { FC, useMemo, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Select } from '@postmill-ai/react/form/select';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

const WhopExperienceSelectInner: FC<{
  name: string;
  companyId: string;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, companyId } = props;
  const t = useT();
  const data = useMemo(() => ({ id: companyId }), [companyId]);
  const {
    items: experiences,
    error,
    loading,
    reload,
  } = useProviderFunctionList('experiences', { data });
  const { getValues } = useSettings();
  const [currentExperience, setCurrentExperience] = useState<
    string | undefined
  >(() => getValues()[name]);
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentExperience(event.target.value);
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
  if (!experiences.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label={t('select_forum', 'Select Forum')}
      onChange={onChangeInner}
      value={currentExperience}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {experiences.map((experience: any) => (
        <option key={experience.id} value={experience.id}>
          {experience.name}
        </option>
      ))}
    </Select>
  );
};

export const WhopExperienceSelect: FC<{
  name: string;
  companyId: string | undefined;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  // Remount the inner selector whenever the parent company changes so the
  // experience list and current value reset without effect-derived setState.
  if (!props.companyId) {
    return null;
  }
  return (
    <WhopExperienceSelectInner
      key={props.companyId}
      {...props}
      companyId={props.companyId}
    />
  );
};
