'use client';

import { FC, useState } from 'react';
import { useProviderFunctionList } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.list';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Select } from '@postmill-ai/react/form/select';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const WhopCompanySelect: FC<{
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
    items: companies,
    error,
    loading,
    reload,
  } = useProviderFunctionList('companies');
  const { getValues } = useSettings();
  const [currentCompany, setCurrentCompany] = useState<string | undefined>(
    () => getValues()[props.name],
  );
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentCompany(event.target.value);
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
  if (!companies.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label={t('select_company', 'Select Company')}
      onChange={onChangeInner}
      value={currentCompany}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {companies.map((company: any) => (
        <option key={company.id} value={company.id}>
          {company.name}
        </option>
      ))}
    </Select>
  );
};
