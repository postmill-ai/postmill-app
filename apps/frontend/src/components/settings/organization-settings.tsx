'use client';

import React, { FC, FormEvent, useCallback, useEffect, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import { PageHeader } from '@postmill-ai/frontend/components/ui/page-header';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { DataExportTab } from '@postmill-ai/frontend/components/settings/data-export.tab';

interface OrganizationProfile {
  name: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  phone: string;
  primaryContactName: string;
  primaryContactEmail: string;
}

type ProfileField = keyof OrganizationProfile;

const EMPTY_PROFILE: OrganizationProfile = {
  name: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  region: '',
  postalCode: '',
  country: '',
  phone: '',
  primaryContactName: '',
  primaryContactEmail: '',
};

const PROFILE_FIELDS = Object.keys(EMPTY_PROFILE) as ProfileField[];

const useOrganizationProfile = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const res = await fetch('/settings/organization');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }, [fetch]);
  return useSWR<Partial<Record<ProfileField, string | null>>>('/settings/organization', load);
};

const toForm = (data?: Partial<Record<ProfileField, string | null>>): OrganizationProfile =>
  Object.fromEntries(PROFILE_FIELDS.map((field) => [field, data?.[field] ?? ''])) as unknown as OrganizationProfile;

export const OrganizationSettings: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const toast = useToaster();
  const modals = useModals();
  const { mutate: mutateGlobal } = useSWRConfig();
  const permissions = usePermissions();
  const { data, error, isLoading, mutate } = useOrganizationProfile();
  const [form, setForm] = useState<OrganizationProfile>(EMPTY_PROFILE);
  const [saving, setSaving] = useState(false);

  const canEdit = !permissions.isResolved || permissions.hasPermission('organization', 'update');
  const canExport = permissions.isSystem === true && permissions.role === 'owner';

  useEffect(() => {
    if (data) setForm(toForm(data));
  }, [data]);

  const set = (field: ProfileField) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm((current) => ({ ...current, [field]: event.target.value }));

  const openExport = useCallback(() => {
    modals.openModal({
      title: t('data_export', 'Organization export'),
      withCloseButton: true,
      size: '900px',
      children: <DataExportTab />,
    });
  }, [modals, t]);

  const save = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setSaving(true);
      try {
        const res = await fetch('/settings/organization', {
          method: 'PUT',
          body: JSON.stringify(form),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const message = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
          toast.show(message || t('organization_save_failed', 'Could not save the organization details'), 'warning');
          return;
        }
        await mutate(await res.json(), { revalidate: false });
        // The organization switcher shows the name.
        mutateGlobal('organizations');
        toast.show(t('organization_saved', 'Organization details saved'));
      } finally {
        setSaving(false);
      }
    },
    [fetch, form, mutate, mutateGlobal, t, toast]
  );

  if (error) {
    return (
      <div className="text-[13px] text-dangerText" role="alert">
        {t('organization_load_failed', 'Could not load the organization details')}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <PageHeader
        title={t('organization', 'Organization')}
        description={t(
          'organization_settings_description',
          'Your organization’s name, address, phone and primary contact.'
        )}
        action={
          canExport ? (
            <Button secondary onClick={openExport}>
              {t('export_organization', 'Export organization')}
            </Button>
          ) : undefined
        }
      />
      {isLoading ? (
        <div className="h-[240px] rounded-[12px] bg-newTableHeader animate-pulse" />
      ) : (
        <form onSubmit={save} className="flex flex-col gap-[16px] max-w-[720px]">
          <fieldset disabled={!canEdit || saving} className="contents">
            <section className="rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] flex flex-col gap-[12px]">
              <Input
                name="name"
                disableForm
                label={t('organization_name', 'Organization name')}
                value={form.name}
                onChange={set('name')}
                required
                maxLength={120}
                autoComplete="organization"
              />
              <Input
                name="phone"
                type="tel"
                disableForm
                label={t('phone', 'Phone')}
                value={form.phone}
                onChange={set('phone')}
                maxLength={40}
                autoComplete="tel"
              />
            </section>

            <section className="rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] flex flex-col gap-[12px]">
              <h2 className="text-[14px] font-[600] text-textColor">{t('address', 'Address')}</h2>
              <Input
                name="addressLine1"
                disableForm
                label={t('address_line_1', 'Street address')}
                value={form.addressLine1}
                onChange={set('addressLine1')}
                maxLength={200}
                autoComplete="address-line1"
              />
              <Input
                name="addressLine2"
                disableForm
                label={t('address_line_2', 'Apartment, suite, etc.')}
                value={form.addressLine2}
                onChange={set('addressLine2')}
                maxLength={200}
                autoComplete="address-line2"
              />
              <div className="grid grid-cols-2 mobile:grid-cols-1 gap-[12px]">
                <Input
                  name="city"
                  disableForm
                  label={t('city', 'City')}
                  value={form.city}
                  onChange={set('city')}
                  maxLength={100}
                  autoComplete="address-level2"
                />
                <Input
                  name="region"
                  disableForm
                  label={t('state_region', 'State / region')}
                  value={form.region}
                  onChange={set('region')}
                  maxLength={100}
                  autoComplete="address-level1"
                />
                <Input
                  name="postalCode"
                  disableForm
                  label={t('postal_code', 'Postal code')}
                  value={form.postalCode}
                  onChange={set('postalCode')}
                  maxLength={20}
                  autoComplete="postal-code"
                />
                <Input
                  name="country"
                  disableForm
                  label={t('country', 'Country')}
                  value={form.country}
                  onChange={set('country')}
                  maxLength={100}
                  autoComplete="country-name"
                />
              </div>
            </section>

            <section className="rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[16px] flex flex-col gap-[12px]">
              <h2 className="text-[14px] font-[600] text-textColor">
                {t('primary_contact', 'Primary contact')}
              </h2>
              <div className="grid grid-cols-2 mobile:grid-cols-1 gap-[12px]">
                <Input
                  name="primaryContactName"
                  disableForm
                  label={t('contact_name', 'Name')}
                  value={form.primaryContactName}
                  onChange={set('primaryContactName')}
                  maxLength={120}
                  autoComplete="off"
                />
                <Input
                  name="primaryContactEmail"
                  type="email"
                  disableForm
                  label={t('contact_email', 'Email')}
                  value={form.primaryContactEmail}
                  onChange={set('primaryContactEmail')}
                  maxLength={254}
                  autoComplete="off"
                />
              </div>
            </section>
          </fieldset>

          {canEdit && (
            <div>
              <Button type="submit" loading={saving} disabled={!form.name.trim()}>
                {t('save_changes', 'Save changes')}
              </Button>
            </div>
          )}
        </form>
      )}
    </div>
  );
};
