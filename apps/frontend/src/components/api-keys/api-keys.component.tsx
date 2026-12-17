'use client';

import { FC, useCallback, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR, { useSWRConfig } from 'swr';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { Button } from '@postmill-ai/react/form/button';
import { Input } from '@postmill-ai/react/form/input';
import {
  useDecisionModal,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import copy from 'copy-to-clipboard';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';
import dayjs from 'dayjs';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreatedKey {
  plaintext: string;
  prefix: string;
  name: string;
}

const useApiKeys = () => {
  const fetch = useFetch();
  return useSWR('api-keys', async () => {
    const res = await fetch('/user/api-keys');
    if (!res.ok) {
      throw Object.assign(new Error(`Failed to load API keys (${res.status})`), {
        status: res.status,
      });
    }
    return res.json();
  }, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    shouldRetryOnError: shouldRetryReadError,
  });
};

const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const toaster = useToaster();
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => {
        copy(text);
        toaster.show(t('label_copied_to_clipboard', '{{label}} copied to clipboard', { label }), 'success');
      }}
      className="cursor-pointer px-[16px] h-[36px] bg-btnSimple hover:bg-boxHover transition-colors rounded-[8px] text-[13px] font-[600] flex items-center gap-[6px]"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
        <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
      </svg>
      {label}
    </button>
  );
};

const toDateTimeLocal = (value: string | null) =>
  value ? dayjs(value).format('YYYY-MM-DDTHH:mm') : '';

const RotateKeyForm: FC<{
  apiKey: ApiKey;
  close: () => void;
  onRotated: (key: CreatedKey) => void;
  onFailed: () => void;
}> = ({ apiKey, close, onRotated, onFailed }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const [name, setName] = useState(apiKey.name);
  // An expired key must not prefill its dead expiry: the replacement would be
  // rejected by the API. Start empty so the operator is asked for a new one.
  const initialExpiry =
    apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() > Date.now()
      ? toDateTimeLocal(apiKey.expiresAt)
      : '';
  const [expiry, setExpiry] = useState(initialExpiry);
  const [submitting, setSubmitting] = useState(false);

  const dateFormat = t('api_key_date_format', 'MMM D, YYYY');
  const currentExpiry = apiKey.expiresAt
    ? dayjs(apiKey.expiresAt).format(dateFormat)
    : t('no_expiry', 'No expiry');
  const replacementExpiry = expiry ? dayjs(expiry).format(dateFormat) : null;
  const expiryMissing = !!apiKey.expiresAt && !expiry;

  // Preserve the exact stored instant when the operator leaves the field alone;
  // only a deliberate change is converted from the browser's local time to ISO.
  const expiresAtForRequest =
    expiry === initialExpiry
      ? apiKey.expiresAt ?? undefined
      : expiry
        ? dayjs(expiry).toISOString()
        : undefined;

  const submit = async () => {
    if (submitting) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      toaster.show(t('key_name_required', 'Key name is required'), 'warning');
      return;
    }
    if (expiryMissing) {
      toaster.show(
        t(
          'rotation_expiry_required',
          'Choose an expiry date for the replacement key'
        ),
        'warning'
      );
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch(`/user/api-keys/${apiKey.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          expiresAt: expiresAtForRequest,
        }),
      });
      if (!response.ok) {
        // The throttler's 429 body is "ThrottlerException: Too Many Requests";
        // show the translated rate-limit text instead.
        toaster.show(
          response.status === 429
            ? t(
                'rate_limited',
                'Too many requests. Please slow down and try again in a moment.'
              )
            : await readErrorMessage(
                response,
                t('failed_to_rotate_api_key', 'Failed to rotate API key')
              ),
          'warning'
        );
        // Refetch so the row shows the server's state: revoked if another
        // session already revoked or rotated it (404).
        onFailed();
        return;
      }
      const result = await response.json();
      if (!result.plaintext) {
        toaster.show(
          t('failed_to_rotate_api_key', 'Failed to rotate API key'),
          'warning'
        );
        return;
      }
      onRotated(result);
      close();
    } catch {
      toaster.show(
        t('failed_to_rotate_api_key', 'Failed to rotate API key'),
        'warning'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-[16px]"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="bg-newBgColorInner border border-newBorder rounded-[8px] p-[12px] text-[13px]">
        <div className="text-newTableText">
          {t('current_key', 'Current key')}
        </div>
        <div className="font-[600] text-textColor">{apiKey.name}</div>
        <div className="text-newTableText mt-[4px]">
          {t('current_expiry', 'Current expiry')}: {currentExpiry}
        </div>
      </div>

      <div className="text-[13px] text-newTableText">
        {t(
          'rotate_api_key_description',
          'This will revoke the current key and create a new one with the same name.'
        )}
      </div>

      <Input
        name="rotateKeyName"
        label={`${t('key_name', 'Key Name')} *`}
        disableForm
        removeError
        value={name}
        onChange={(event) => setName(event.target.value)}
        maxLength={100}
      />

      <div className="flex flex-col gap-[6px]">
        <Input
          name="rotateKeyExpiry"
          type="datetime-local"
          label={t('expiry', 'Expiry')}
          disableForm
          removeError
          value={expiry}
          onChange={(event) => setExpiry(event.target.value)}
        />
        <div
          className={`text-[12px] ${
            expiryMissing ? 'text-dangerText' : 'text-newTableText'
          }`}
        >
          {expiryMissing
            ? t(
                'rotation_expiry_required',
                'Choose an expiry date for the replacement key.'
              )
            : replacementExpiry
              ? t(
                  'replacement_expires_on',
                  'The replacement key will expire on {{date}}.',
                  { date: replacementExpiry }
                )
              : t(
                  'replacement_no_expiry',
                  'The replacement key will not expire.'
                )}
        </div>
      </div>

      <div className="flex justify-end gap-[8px]">
        <Button secondary onClick={close} disabled={submitting}>
          {t('cancel', 'Cancel')}
        </Button>
        <Button type="submit" danger loading={submitting}>
          {t('rotate', 'Rotate')}
        </Button>
      </div>
    </form>
  );
};

export const ApiKeysSection: FC<{ onKeyCreated?: (key: CreatedKey) => void }> = ({ onKeyCreated }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const decision = useDecisionModal();
  const modals = useModals();
  const { mutate } = useSWRConfig();
  const t = useT();
  const { data: keys, error, isLoading, isValidating, mutate: reloadKeys } = useApiKeys();
  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyExpiry, setNewKeyExpiry] = useState('');
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);

  const createKey = useCallback(async () => {
    if (!newKeyName.trim()) {
      toaster.show(t('key_name_required', 'Key name is required'), 'warning');
      return;
    }
    try {
      const response = await fetch('/user/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newKeyName.trim(),
          // datetime-local has no timezone; send the user's selected local
          // instant so the server doesn't interpret it in its own timezone.
          expiresAt: newKeyExpiry ? dayjs(newKeyExpiry).toISOString() : undefined,
        }),
      });
      if (!response.ok) {
        // The throttler's 429 body is "ThrottlerException: Too Many Requests";
        // show the translated rate-limit text instead.
        toaster.show(
          response.status === 429
            ? t(
                'rate_limited',
                'Too many requests. Please slow down and try again in a moment.'
              )
            : await readErrorMessage(
                response,
                t('failed_to_create_api_key', 'Failed to create API key')
              ),
          'warning'
        );
        return;
      }
      const result = await response.json();
      if (result.plaintext) {
        setCreatedKey(result);
        onKeyCreated?.(result);
        toaster.show(t('api_key_created_toast', 'API key created!'), 'success');
      }
      setCreating(false);
      setNewKeyName('');
      setNewKeyExpiry('');
      mutate('api-keys');
    } catch {
      toaster.show(t('failed_to_create_api_key', 'Failed to create API key'), 'warning');
    }
  }, [newKeyName, newKeyExpiry, fetch, mutate, toaster, onKeyCreated, t]);

  const revokeKey = useCallback(async (id: string, name: string) => {
    const approved = await decision.open({
      title: t('revoke_api_key', 'Revoke API Key?'),
      description: t(
        'revoke_api_key_description',
        'This will permanently revoke "{{name}}". Any integrations using this key will stop working immediately.',
        { name }
      ),
      approveLabel: t('revoke', 'Revoke'),
      cancelLabel: t('cancel', 'Cancel'),
      approveDanger: true,
    });
    if (!approved) return;
    try {
      const response = await fetch(`/user/api-keys/${id}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        toaster.show(
          t('failed_to_revoke_api_key', 'Failed to revoke API key'),
          'warning'
        );
        // Refetch so the row shows the server's state: still active after a 403/429/500, or refreshed when the key is not found (404). Revoking an already-revoked key succeeds, so a concurrent revoke lands on the success path.
        mutate('api-keys');
        return;
      }
      toaster.show(t('api_key_revoked_toast', 'API key revoked'), 'success');
      mutate('api-keys');
    } catch {
      toaster.show(t('failed_to_revoke_api_key', 'Failed to revoke API key'), 'warning');
    }
  }, [decision, fetch, mutate, toaster, t]);

  const openRotateKey = useCallback((apiKey: ApiKey) => {
    modals.openModal({
      title: t('rotate_api_key', 'Rotate API Key?'),
      size: 480,
      children: (close) => (
        <RotateKeyForm
          apiKey={apiKey}
          close={close}
          onRotated={(result) => {
            setCreatedKey(result);
            onKeyCreated?.(result);
            toaster.show(
              t('api_key_rotated_toast', 'API key rotated!'),
              'success'
            );
            mutate('api-keys');
          }}
          onFailed={() => mutate('api-keys')}
        />
      ),
    });
  }, [modals, onKeyCreated, toaster, mutate, t]);

  // Keep the section mounted while a no-data retry is in flight (SWR sets
  // isLoading on revalidation when nothing is cached) so the error card and
  // Create action do not disappear, and keep a just-created key's one-time
  // plaintext modal on screen until the user dismisses it.
  if (isLoading && !error && !createdKey) return null;

  return (
    <div className="flex flex-col gap-[20px]">
      {createdKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="bg-newBgColorInnerInner rounded-[12px] border border-newBorder p-[24px] max-w-[500px] w-full mx-[16px]">
            <div className="text-[18px] font-[700] mb-[8px]">{t('api_key_created', 'API Key Created')}</div>
            <div className="text-[14px] text-newTableText mb-[16px]">
              {t('api_key_created_description', 'Copy your new API key now. For security, it will only be shown once.')}
            </div>
            <div className="bg-newBgColorInner border border-newBorder rounded-[8px] p-[16px] mb-[12px]">
              <div className="text-[12px] text-newTableText mb-[4px]">{createdKey.name}</div>
              <code className="text-[14px] break-all select-all">{createdKey.plaintext}</code>
            </div>
            <div className="bg-red-900/20 border border-red-500/30 rounded-[8px] p-[12px] mb-[16px]">
              <div className="text-[13px] text-dangerText font-[500]">
                {t('api_key_warning', 'You will not be able to see this key again. Copy it now or you will have to create a new one.')}
              </div>
            </div>
            <div className="flex gap-[8px]">
              <CopyButton text={createdKey.plaintext} label={t('copy_key', 'Copy Key')} />
              <button
                type="button"
                onClick={() => setCreatedKey(null)}
                className="cursor-pointer px-[16px] h-[36px] bg-btnSimple hover:bg-boxHover transition-colors rounded-[8px] text-[13px] font-[600]"
              >
                {t('done', 'Done')}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex justify-between items-center">
        <div>
          <div className="text-[15px] font-[600]">
            {t('api_keys', 'API Keys')}
          </div>
          <div className="text-[13px] text-newTableText mt-[2px]">
            {t('api_keys_description', 'Manage API keys for programmatic access to Postmill.')}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="cursor-pointer px-[20px] h-[44px] bg-[#2B5CD3] hover:bg-[#5520CB] transition-colors text-white rounded-[8px] text-[15px] font-[600]"
        >
          {t('create_key', 'Create Key')}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="bg-newBgColorInner rounded-[12px] border border-newBorder p-[20px] flex flex-col items-start gap-[12px]"
        >
          <div>
            <div className="text-[14px] font-[600] text-dangerText">
              {t('failed_to_load_api_keys', 'Failed to load API keys')}
            </div>
            <div className="text-[13px] text-newTableText mt-[2px]">
              {t('failed_to_load_api_keys_description', 'Check your connection and try again.')}
            </div>
          </div>
          <Button secondary loading={isValidating} disabled={isValidating} onClick={() => reloadKeys()}>
            {t('try_again', 'Try again')}
          </Button>
        </div>
      )}

      {creating && (
        <div className="bg-newBgColorInner rounded-[12px] border border-newBorder overflow-hidden">
          <div className="bg-newBgColorInner px-[20px] py-[14px] border-b border-newBorder">
            <div className="text-[15px] font-[600]">
              {t('create_api_key', 'Create API Key')}
            </div>
          </div>
          <div className="p-[20px] flex flex-col gap-[16px]">
            <div className="flex flex-col gap-[6px]">
              <label className="text-[13px] font-[600] text-newTableText">
                {t('key_name', 'Key Name')} *
              </label>
              <input
                className="bg-newBgColorInner border border-newBorder rounded-[8px] px-[16px] h-[44px] text-textColor outline-hidden"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                placeholder={t('my_api_key_placeholder', 'My API Key')}
                maxLength={100}
              />
            </div>
            <div className="flex flex-col gap-[6px]">
              <label className="text-[13px] font-[600] text-newTableText">
                {t('expires_at', 'Expires At')}
              </label>
              <input
                type="datetime-local"
                className="bg-newBgColorInner border border-newBorder rounded-[8px] px-[16px] h-[44px] text-textColor outline-hidden"
                value={newKeyExpiry}
                onChange={(e) => setNewKeyExpiry(e.target.value)}
              />
            </div>
            <div className="flex gap-[8px]">
              <button
                type="button"
                onClick={createKey}
                className="cursor-pointer px-[20px] h-[44px] bg-[#2B5CD3] hover:bg-[#5520CB] transition-colors text-white rounded-[8px] text-[15px] font-[600]"
              >
                {t('create', 'Create')}
              </button>
              <button
                type="button"
                onClick={() => { setCreating(false); setNewKeyName(''); setNewKeyExpiry(''); }}
                className="cursor-pointer px-[20px] h-[44px] bg-btnSimple hover:bg-boxHover transition-colors rounded-[8px] text-[15px] font-[600]"
              >
                {t('cancel', 'Cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {(!keys || keys.length === 0) && !creating && !error && (
        <div className="bg-newBgColorInner rounded-[12px] border border-newBorder p-[20px]">
          <div className="text-[14px] text-newTableText">
            {t('no_api_keys', 'No API keys yet. Create one to get started.')}
          </div>
        </div>
      )}

      {keys && keys.length > 0 && (
        <div className="bg-newBgColorInnerInner rounded-[12px] border border-newBorder overflow-hidden">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="bg-newBgColorInner border-b border-newBorder">
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('name', 'Name')}</th>
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('prefix', 'Prefix')}</th>
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('created', 'Created')}</th>
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('last_used', 'Last Used')}</th>
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('expiry', 'Expiry')}</th>
                <th className="text-left px-[16px] py-[10px] font-[600] text-newTableText">{t('status', 'Status:')}</th>
                <th className="text-right px-[16px] py-[10px] font-[600] text-newTableText">{t('actions', 'Actions')}</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((key: ApiKey) => (
                <tr key={key.id} className="border-b border-newBorder last:border-b-0">
                  <td className="px-[16px] py-[12px]">{key.name}</td>
                  <td className="px-[16px] py-[12px] font-mono">{key.prefix}&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;</td>
                  <td className="px-[16px] py-[12px]">{formatDateForLanguage(key.createdAt, t('api_key_date_format', 'MMM D, YYYY'))}</td>
                  <td className="px-[16px] py-[12px]">{key.lastUsedAt ? formatDateForLanguage(key.lastUsedAt, t('api_key_date_format', 'MMM D, YYYY')) : '-'}</td>
                  <td className="px-[16px] py-[12px]">{key.expiresAt ? formatDateForLanguage(key.expiresAt, t('api_key_date_format', 'MMM D, YYYY')) : '-'}</td>
                  <td className="px-[16px] py-[12px]">
                    {key.revokedAt ? (
                      <span className="text-dangerText">{t('revoked', 'Revoked')}</span>
                    ) : key.expiresAt && new Date(key.expiresAt) < new Date() ? (
                      <span className="text-amber-600">{t('expired', 'Expired')}</span>
                    ) : (
                      <span className="text-green-700 dark:text-green-400">{t('active', 'Active')}</span>
                    )}
                  </td>
                  <td className="px-[16px] py-[12px] text-right">
                    <div className="flex gap-[6px] justify-end">
                      {!key.revokedAt && (
                        <>
                          <Button
                            size="compact"
                            secondary
                            onClick={() => openRotateKey(key)}
                          >
                            {t('rotate', 'Rotate')}
                          </Button>
                          <Button
                            size="compact"
                            danger
                            onClick={() => revokeKey(key.id, key.name)}
                          >
                            {t('revoke', 'Revoke')}
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
