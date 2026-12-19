'use client';
import { TopTitle } from '@postmill-ai/frontend/components/launches/helpers/top.title.component';
import React, { FC, useCallback, useState } from 'react';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import type { Integration } from '@prisma/client';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Button } from '@postmill-ai/react/form/button';
import { Slider } from '@postmill-ai/react/form/slider';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const Element: FC<{
  setting: any;
  onChange: (value: any) => void;
}> = (props) => {
  const { setting, onChange } = props;
  const [value, setValue] = useState(setting.value);
  return (
    <div className="flex flex-col gap-[10px]">
      <div>{setting.title}</div>
      <div className="text-[14px]">{setting.description}</div>
      <Slider
        value={value === true ? 'on' : 'off'}
        onChange={() => {
          setValue(!value);
          onChange(!value);
        }}
        fill={true}
        ariaLabel={setting.title}
      />
    </div>
  );
};
export const SettingsModal: FC<{
  integration: Integration;
  onClose: () => void;
}> = (props) => {
  const fetch = useFetch();
  const t = useT();
  const toaster = useToaster();
  const { onClose, integration } = props;
  const modal = useModals();
  const [saving, setSaving] = useState(false);
  const [values, setValues] = useState(() => {
    try {
      return JSON.parse(integration?.additionalSettings || '[]');
    } catch {
      return [];
    }
  });
  const changeValue = useCallback(
    (index: number) => (value: any) => {
      const newValues = [...values];
      newValues[index].value = value;
      setValues(newValues);
    },
    [values]
  );
  const save = useCallback(async () => {
    if (saving) {
      return;
    }
    setSaving(true);
    let res: Response;
    try {
      res = await fetch(`/integrations/${integration.id}/settings`, {
        method: 'POST',
        body: JSON.stringify({
          additionalSettings: JSON.stringify(values),
        }),
      });
    } catch {
      toaster.show(
        t('failed_to_update_settings', 'Failed to update settings'),
        'warning'
      );
      setSaving(false);
      return;
    }
    if (!res.ok) {
      // The shared fetch resolves on 4xx/5xx — surface the server message and
      // keep the dialog (and the user's edits) intact.
      toaster.show(
        (await res.json().catch(() => null))?.message ||
          t('failed_to_update_settings', 'Failed to update settings'),
        'warning'
      );
      setSaving(false);
      return;
    }
    modal.closeAll();
    onClose();
  }, [saving, values, integration, fetch, modal, onClose, toaster, t]);
  return (
    <div>
      <div className="mt-[16px]">
        {values.map((setting: any, index: number) => (
          <Element
            key={setting.title}
            setting={setting}
            onChange={changeValue(index)}
          />
        ))}
      </div>

      <div className="my-[16px] flex gap-[10px]">
        <Button onClick={save} loading={saving} disabled={saving}>
          {t('save', 'Save')}
        </Button>
      </div>
    </div>
  );
};
