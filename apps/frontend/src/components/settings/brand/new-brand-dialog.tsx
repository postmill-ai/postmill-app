'use client';

import React, { useEffect, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { ColorPicker } from '@postmill-ai/react/form/color.picker';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { withBrandLogoRoles } from './brand-visual-fields';

interface NewBrandForm {
  name: string;
  instructions: string;
}

interface SelectedLogo {
  fileId: string;
  url: string;
}

const responseMessage = async (response: Response) => {
  const body = await response.json().catch(() => ({})) as { message?: unknown };
  return typeof body.message === 'string' ? body.message : undefined;
};

export const NewBrandDialog = ({ close, onCreated }: {
  close: () => void;
  onCreated: () => Promise<void>;
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const form = useForm<NewBrandForm>({ defaultValues: { name: '', instructions: '' } });
  const [logo, setLogo] = useState<SelectedLogo | null>(null);
  const [palette, setPalette] = useState<string[]>([]);
  const [newColor, setNewColor] = useState('#2b5cd3');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const frame = requestAnimationFrame(() => document.getElementById('new-brand-name')?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const logoPicker = useMediaPicker({
    title: t('brand_logo', 'Brand logo'),
    kinds: ['image'],
    requireFile: true,
    importName: 'brand-logo',
    onSelect: (item) => {
      if (item.fileId) setLogo({ fileId: item.fileId, url: item.url });
    },
  });

  const addColor = () => {
    const hex = newColor.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(hex) && !palette.includes(hex)) {
      setPalette((current) => [...current, hex]);
    }
  };

  const submit = form.handleSubmit(async (values) => {
    if (saving) return;
    if (!values.name.trim()) {
      form.setError('name', { message: t('brand_name_missing', 'Name is required') });
      return;
    }
    setSaving(true);
    setError('');
    try {
      const body: Record<string, unknown> = { name: values.name.trim() };
      const instructions = values.instructions.trim();
      if (instructions) body.instructions = instructions;
      if (palette.length) body.palette = palette;
      if (logo) {
        body.logoFileIds = withBrandLogoRoles(
          [logo.fileId],
          [{ fileId: logo.fileId, role: 'main' }],
        );
      }
      const response = await fetch('/brands', { method: 'POST', body: JSON.stringify(body) });
      if (!response.ok) {
        const message = await responseMessage(response);
        setError(
          (response.status === 402 && (message || t(
            'brand_kit_plan_limit',
            'Your plan has reached its Brand Kit limit. Upgrade your plan to create another brand.',
          )))
          || (response.status === 403 && (message || t(
            'brand_create_permission_denied',
            'You do not have permission to create brands.',
          )))
          || message
          || t('brand_create_failed', 'Failed to create brand'),
        );
        return;
      }
      toaster.show(t('brand_created', 'Brand created'), 'success');
      try {
        await onCreated();
      } catch {
        toaster.show(t('brand_refresh_failed', 'Some brand details could not be refreshed.'), 'warning');
      }
      close();
    } catch {
      setError(t('brand_create_failed', 'Failed to create brand'));
    } finally {
      setSaving(false);
    }
  });

  return (
    <FormProvider {...form}>
      <form onSubmit={submit} className="flex w-full flex-col gap-[16px] text-textColor">
        <p className="text-[13px] leading-[1.6] text-newTableText">
          {t('new_brand_dialog_description', 'Add the basics now. You can add fonts, voice and templates anytime.')}
        </p>
        <Input
          id="new-brand-name"
          name="name"
          label={t('brand_name_required', 'Brand name (required)')}
          aria-label={t('brand_name_required', 'Brand name (required)')}
          autoComplete="off"
        />
        <div className="flex flex-col gap-[8px]">
          <span className="text-[14px]">{t('logo_optional', 'Logo (optional)')}</span>
          <Button
            secondary
            onClick={logoPicker.open}
            className="h-auto! min-h-[112px] w-full border-dashed p-[12px]"
          >
            <span className="flex w-full flex-col items-center justify-center gap-[8px]">
              {logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={logo.url} alt={t('new_brand_logo_preview', 'New brand logo preview')} className="h-[64px] w-[64px] rounded-[8px] object-contain" />
              ) : null}
              <span>{logo ? t('replace', 'Replace') : t('new_brand_add_logo', 'Add a logo')}</span>
            </span>
          </Button>
          {logoPicker.element}
        </div>
        <div className="flex flex-col gap-[8px]">
          <span className="text-[14px]">{t('brand_colors_optional', 'Brand colors (optional)')}</span>
          {palette.length ? (
            <div className="flex flex-wrap gap-[8px]">
              {palette.map((color) => (
                <span key={color} className="flex items-center gap-[6px] rounded-[8px] border border-newTableBorder px-[8px] py-[5px] text-[12px]">
                  <span role="img" aria-label={color} title={color} className="h-[20px] w-[20px] rounded-[4px] border border-newTableBorder" style={{ backgroundColor: color }} />
                  {color}
                  <Button
                    secondary
                    aria-label={t('remove_brand_color', 'Remove {{color}}', { color })}
                    onClick={() => setPalette((current) => current.filter((entry) => entry !== color))}
                    className="h-auto! min-h-[24px] px-[6px]!"
                  >
                    ×
                  </Button>
                </span>
              ))}
            </div>
          ) : null}
          <ColorPicker
            name="newColor"
            label={t('new_brand_choose_color', 'Choose a colour')}
            enabled
            canBeCancelled={false}
            value={newColor}
            onChange={(event) => setNewColor(event.target.value)}
          />
          <Button secondary onClick={addColor} className="self-start">
            {t('add_color', 'Add colour')}
          </Button>
        </div>
        <Input
          name="instructions"
          label={t('new_brand_description_label', 'What does this brand do? (optional, helps AI suggestions)')}
          aria-label={t('new_brand_description_label', 'What does this brand do? (optional, helps AI suggestions)')}
          autoComplete="off"
        />
        <p className="text-[12px] text-newTableText">
          {t('new_brand_next_steps', 'After this: Fonts · Brand voice · Templates · Channels')}
        </p>
        {error ? <div role="alert" className="rounded-[8px] bg-dangerText/10 p-[10px] text-[13px] text-dangerText">{error}</div> : null}
        <div className="flex justify-end gap-[8px]">
          <Button secondary onClick={close} disabled={saving}>{t('cancel', 'Cancel')}</Button>
          <Button type="submit" loading={saving} disabled={saving}>{t('create_brand_sentence', 'Create brand')}</Button>
        </div>
      </form>
    </FormProvider>
  );
};
