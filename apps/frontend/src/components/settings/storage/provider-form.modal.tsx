'use client';

import React, { useState } from 'react';
import { formatDateForLanguage } from '@postmill-ai/frontend/components/dashboard/dayjs-locale';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { CampaignSelector } from '@postmill-ai/frontend/components/campaigns/selector/campaign-selector';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { ExtraField } from '@postmill-ai/frontend/components/settings/shared/kit/fields';
import {
  ProviderExtraFieldSpec,
  ProviderFormState,
} from '@postmill-ai/frontend/components/settings/shared/kit/provider-surface.types';

// Field specs rendered through the shared kit `ExtraField` renderer instead of
// hand-rolled <input> markup. Credentials + config all live in the form's
// `extra` bag; `handleSave`/`handleTest` assemble the existing PUT/test body.
const NAME_SPEC: ProviderExtraFieldSpec = {
  type: 'instance-name',
  key: 'name',
  label: 'Name',
  placeholder: 'My Storage',
};

const DEFAULT_CREDENTIAL_SPECS: ProviderExtraFieldSpec[] = [
  { type: 'text', key: 'accessKeyId', label: 'Access Key ID', placeholder: 'AKIA...' },
  {
    type: 'password',
    key: 'secretAccessKey',
    label: 'Secret Access Key',
    placeholder: '••••••••',
  },
];

// R2, MediaLocker and Storj cannot derive a public base from their endpoint,
// so their adapters reject a config without one. The shared catalog label no
// longer says "(optional)"; the required marker is the asterisk added by the
// field renderer for specs flagged below.
const PUBLIC_URL_SPEC: ProviderExtraFieldSpec = {
  type: 'text',
  key: 'publicUrl',
  label: 'Public URL',
  placeholder: 'https://cdn.example.com',
};

const REQUIRED_PUBLIC_URL_SPEC: ProviderExtraFieldSpec = {
  ...PUBLIC_URL_SPEC,
  required: true,
};

const DEFAULT_CONFIG_SPECS: ProviderExtraFieldSpec[] = [
  { type: 'text', key: 'region', label: 'Region', placeholder: 'us-east-1' },
  { type: 'text', key: 'bucket', label: 'Bucket', placeholder: 'my-bucket' },
  {
    type: 'text',
    key: 'endpoint',
    label: 'Custom Endpoint (optional)',
    placeholder: 'https://...',
  },
  PUBLIC_URL_SPEC,
];

// Per-type field sets; types not listed here fall back to the S3-style defaults.
// Credential keys ride inside the (encrypted) credentials JSON; config keys are
// top-level columns on the storage config row.
const TYPE_FIELD_SPECS: Record<
  string,
  { credentials: ProviderExtraFieldSpec[]; config: ProviderExtraFieldSpec[] }
> = {
  BACKBLAZE_B2: {
    // B2 calls the S3 credential pair keyId/applicationKey; the kernel adapter
    // maps these declared names onto the S3 client's authentication fields.
    credentials: [
      {
        type: 'password',
        key: 'keyId',
        label: 'Key ID',
        placeholder: '005...',
        required: true,
      },
      {
        type: 'password',
        key: 'applicationKey',
        label: 'Application Key',
        placeholder: '••••••••',
        required: true,
      },
    ],
    config: DEFAULT_CONFIG_SPECS,
  },
  CLOUDFLARE_R2: {
    credentials: DEFAULT_CREDENTIAL_SPECS,
    // R2 has no default endpoint derivation — the backend adapter throws
    // without it (POSTMILL-APP-W), so it is required here, not "optional".
    config: [
      { type: 'text', key: 'bucket', label: 'Bucket', placeholder: 'my-bucket', required: true },
      {
        type: 'text',
        key: 'endpoint',
        label: 'Endpoint (required)',
        placeholder: 'https://<accountId>.r2.cloudflarestorage.com',
        required: true,
      },
      REQUIRED_PUBLIC_URL_SPEC,
    ],
  },
  IDRIVE_E2: {
    credentials: DEFAULT_CREDENTIAL_SPECS,
    // The backend derives https://s3.<region>.idrivee2.com when the optional
    // endpoint is blank, so the region must be present (and documented).
    config: [
      { type: 'text', key: 'region', label: 'Region', placeholder: 'us-east-1', required: true },
      { type: 'text', key: 'bucket', label: 'Bucket', placeholder: 'my-bucket', required: true },
      {
        type: 'text',
        key: 'endpoint',
        label: 'Custom Endpoint (optional)',
        placeholder: 'https://s3.us-east-1.idrivee2.com',
      },
      {
        type: 'text',
        key: 'publicUrl',
        label: 'Public URL (optional)',
        placeholder: 'https://cdn.example.com',
      },
    ],
  },
  MEDIALOCKER: {
    credentials: [
      {
        type: 'text',
        key: 'bucketId',
        label: 'Bucket ID',
        placeholder: 'b3f1c2d4-…',
      },
      {
        type: 'password',
        key: 'apiKey',
        label: 'Secret Access Key',
        placeholder: '••••••••',
      },
      {
        type: 'text',
        key: 'baseUrl',
        label: 'API Base URL (optional)',
        placeholder: 'https://api.medialocker.io',
      },
    ],
    config: [REQUIRED_PUBLIC_URL_SPEC],
  },
  // Storj's gateway cannot serve objects publicly without a Linksharing or
  // custom-domain base, so Public URL is required even though the rest of its
  // fields match the S3 defaults.
  STORJ: {
    credentials: DEFAULT_CREDENTIAL_SPECS,
    config: [
      ...DEFAULT_CONFIG_SPECS.filter((spec) => spec.key !== 'publicUrl'),
      REQUIRED_PUBLIC_URL_SPEC,
    ],
  },
};

interface ProviderFormModalProps {
  onClose: () => void;
  onSaved: () => void;
  editProvider?: any;
  presetType?: string;
}

export const ProviderFormModal: React.FC<ProviderFormModalProps> = ({
  onClose,
  onSaved,
  editProvider,
  presetType,
}) => {
  const translate = useT();
  const fetch = useFetch();
  // The clicked row fixes the type (channels pattern) — no type picker here.
  const type = editProvider?.type || presetType || 'S3';
  const [state, setState] = useState<ProviderFormState>({
    name: editProvider?.name || '',
    credentials: {},
    extra: {
      region: editProvider?.region || '',
      bucket: editProvider?.bucket || '',
      endpoint: editProvider?.endpoint || '',
      publicUrl: editProvider?.publicUrl || '',
    },
  });
  const [testResult, setTestResult] = useState<{
    ok?: boolean;
    error?: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const setName = (value: string) => setState((s) => ({ ...s, name: value }));
  const setExtra = (key: string, value: any) =>
    setState((s) => ({ ...s, extra: { ...s.extra, [key]: value } }));
  const setCredentials = (patch: Record<string, string>) =>
    setState((s) => ({ ...s, credentials: { ...s.credentials, ...patch } }));

  // Generic/instance-name field renderers consume this prop bag.
  const fieldProps = {
    state,
    setName,
    setExtra,
    setCredentials,
    meta: editProvider,
    identifier: type,
    basePath: '/settings/storage',
  };

  // Field specs resolve per selected type; unlisted types get the S3 defaults.
  const { credentials: credentialSpecs, config: configSpecs } =
    TYPE_FIELD_SPECS[type] ?? {
      credentials: DEFAULT_CREDENTIAL_SPECS,
      config: DEFAULT_CONFIG_SPECS,
    };

  // Pick each credential-spec key's non-empty value out of `state.extra`
  // (exactly how accessKeyId/secretAccessKey were picked before); the block is
  // dropped entirely when every credential field is empty.
  const pickCredentials = (): Record<string, string> | undefined => {
    const credentials: Record<string, string> = {};
    for (const spec of credentialSpecs) {
      const value = state.extra[spec.key];
      if (value) credentials[spec.key] = value;
    }
    return Object.keys(credentials).length > 0 ? credentials : undefined;
  };

  // Config specs flagged `required` are enforced client-side (the kit renderer
  // only draws the asterisk) so an incomplete form never reaches the API.
  const missingRequiredLabels = () =>
    configSpecs
      .filter((s) => s.required && !String(state.extra[s.key] ?? '').trim())
      .map((s) => s.label || s.key);

  const handleTest = async () => {
    const missing = missingRequiredLabels();
    if (missing.length > 0) {
      setTestResult({
        ok: false,
        error: translate(
          'missing_required_fields_note',
          'Missing required fields: {{fields}}',
          { fields: missing.join(', ') }
        ),
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const testBody: any = {};
      const credentials = pickCredentials();
      if (type !== 'LOCAL' && credentials) {
        testBody.credentials = credentials;
      }
      // Test exactly what Save would persist — including a field the user
      // cleared — so Test and Save cannot disagree about the config.
      for (const spec of configSpecs) {
        testBody[spec.key] = state.extra[spec.key];
      }

      const res = await fetch('/settings/storage/' + (editProvider?.id || 'temp') + '/test', {
        method: 'POST',
        ...(Object.keys(testBody).length > 0 && {
          body: JSON.stringify(testBody),
          headers: { 'Content-Type': 'application/json' },
        }),
      });
      const data = await res.json();
      setTestResult(data);
    } catch {
      setTestResult({ ok: false, error: translate('test_request_failed', 'Test request failed') });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    const missing = missingRequiredLabels();
    if (missing.length > 0) {
      setTestResult({
        ok: false,
        error: translate(
          'missing_required_fields_note',
          'Missing required fields: {{fields}}',
          { fields: missing.join(', ') }
        ),
      });
      return;
    }
    setSaving(true);
    try {
      const body: any = { name: state.name };
      for (const spec of configSpecs) {
        body[spec.key] = state.extra[spec.key];
      }

      if (!editProvider?.id) {
        body.type = type;
      }

      const credentials = pickCredentials();
      if (type !== 'LOCAL' && credentials) {
        body.credentials = credentials;
      }

      const res = await fetch(
        '/settings/storage' + (editProvider?.id ? '/' + editProvider.id : ''),
        {
          method: editProvider?.id ? 'PUT' : 'POST',
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
        }
      );

      if (!res.ok) {
        const err = await res.json();
        setTestResult({
          ok: false,
          error: err.message || err.error || translate('save_failed', 'Failed to save'),
        });
        return;
      }

      onSaved();
    } catch (err: any) {
      setTestResult({ ok: false, error: err.message });
    } finally {
      setSaving(false);
    }
  };

  const showCredentials = type !== 'LOCAL';

  // Chromeless content: the shared modal frame supplies the title
  // (`<icon> <name> Setup|Edit`), the X, Esc, and backdrop close.
  return (
    <div className="flex flex-col gap-[16px] w-[500px] max-w-full">
      {editProvider?.id && (
        <div className="flex items-center gap-[8px] text-[12px] -mb-[4px]">
          <span className="rounded-[4px] px-[6px] py-[2px] bg-green-900/20 text-green-900 dark:text-green-400">
            {translate('config_status_configured', 'Configured')}
          </span>
          {editProvider?.updatedAt && (
            <span className="text-newTableText">
              {translate('config_last_updated', 'Last updated {{date}}', {
                date: formatDateForLanguage(editProvider.updatedAt, 'MMM D, YYYY h:mm A'),
              })}
            </span>
          )}
        </div>
      )}
      <ExtraField spec={NAME_SPEC} {...fieldProps} />

      {showCredentials &&
        credentialSpecs.map((spec) => (
          <ExtraField key={spec.key} spec={spec} {...fieldProps} />
        ))}

      {configSpecs.map((spec) => (
        <ExtraField key={spec.key} spec={spec} {...fieldProps} />
      ))}

      {testResult && (
        <div
          className={`p-[12px] rounded-[8px] text-[13px] ${
            testResult.ok
              ? 'bg-[#1a3a1a] text-textColor'
              : 'bg-[#3a1a1a] text-[#f87171]'
          }`}
        >
          {testResult.ok
            ? translate('connection_successful', 'Connection successful!')
            : translate('connection_failed_reason', 'Connection failed: {{reason}}', {
                reason: testResult.error,
              })}
        </div>
      )}

      {editProvider?.id && (
        <CampaignSelector entityType="storage" entityId={editProvider.id} />
      )}

      <div className="flex gap-[12px] justify-end mt-[8px]">
        <button
          onClick={onClose}
          className="px-[16px] py-[8px] rounded-[8px] bg-btnSimple text-newTableText text-[13px] hover:bg-boxHover transition-colors"
        >
          {translate('cancel', 'Cancel')}
        </button>
        {editProvider && (
          <button
            onClick={handleTest}
            disabled={testing}
            className="px-[16px] py-[8px] rounded-[8px] bg-[#1a2a3a] text-blue-700 dark:text-blue-400 text-[13px] hover:bg-[#2a3a4a] transition-colors disabled:opacity-50"
          >
            {testing ? translate('testing', 'Testing...') : translate('test_connection', 'Test Connection')}
          </button>
        )}
        <button
          onClick={handleSave}
          disabled={saving || !state.name.trim()}
          className="px-[16px] py-[8px] rounded-[8px] bg-btnPrimary text-white text-[13px] font-medium hover:bg-btnPrimary/80 transition-colors disabled:opacity-50"
        >
          {saving
            ? translate('saving', 'Saving...')
            : editProvider
              ? translate('update', 'Update')
              : translate('add_provider', 'Add Provider')}
        </button>
      </div>
    </div>
  );
};
