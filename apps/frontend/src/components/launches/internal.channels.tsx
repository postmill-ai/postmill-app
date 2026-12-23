'use client';
import { FC, useCallback, useEffect, useRef, useState } from 'react';
import {
  Integrations,
  useCalendar,
} from '@postmill-ai/frontend/components/launches/calendar.context';
import { PickPlatforms } from '@postmill-ai/frontend/components/launches/helpers/pick.platform.component';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { Select } from '@postmill-ai/react/form/select';
import { Slider } from '@postmill-ai/react/form/slider';
import { Input } from '@postmill-ai/react/form/input';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import clsx from 'clsx';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
const delayOptions = [
  {
    name: 'Immediately',
    value: 0,
  },
  {
    name: '1 hour',
    value: 3600000,
  },
  {
    name: '2 hours',
    value: 7200000,
  },
  {
    name: '3 hours',
    value: 10800000,
  },
  {
    name: '8 hours',
    value: 28800000,
  },
  {
    name: '12 hours',
    value: 43200000,
  },
  {
    name: '15 hours',
    value: 54000000,
  },
  {
    name: '24 hours',
    value: 86400000,
  },
];
type InternalChannelsProps = {
  plugs: {
    identifier: string;
    title: string;
    description: string;
    pickIntegration: string[];
    fields: {
      name: string;
      description: string;
      type: string;
      placeholder: string;
      validation?: RegExp;
    }[];
  }[];
  onReady?: () => void;
};

const InternalChannelsList: FC<InternalChannelsProps> = ({ plugs, onReady }) => {
  const readyPlugs = useRef(new Set<string>());
  const handlePlugReady = useCallback(
    (identifier: string) => {
      readyPlugs.current.add(identifier);
      if (plugs.every((plug) => readyPlugs.current.has(plug.identifier))) {
        onReady?.();
      }
    },
    [plugs, onReady]
  );
  return (
    <div>
      {plugs.map((plug) => (
        <Plug plug={plug} key={plug.identifier} onReady={handlePlugReady} />
      ))}
    </div>
  );
};

export const InternalChannels: FC<InternalChannelsProps> = (props) => (
  <InternalChannelsList
    key={JSON.stringify(props.plugs.map((plug) => plug.identifier))}
    {...props}
  />
);
const PlugField: FC<{
  plugIdentifier: string;
  field: {
    name: string;
    description: string;
    type: string;
    placeholder: string;
    validation?: RegExp;
  };
}> = ({ plugIdentifier, field }) => {
  const fieldName = `plug--${plugIdentifier}--${field.name}`;

  if (field.type === 'textarea') {
    return (
      <Textarea
        label={field.description}
        name={fieldName}
        placeholder={field.placeholder}
      />
    );
  }

  return (
    <Input
      label={field.description}
      name={fieldName}
      placeholder={field.placeholder}
    />
  );
};

const Plug: FC<{
  plug: {
    identifier: string;
    title: string;
    description: string;
    pickIntegration: string[];
    fields: {
      name: string;
      description: string;
      type: string;
      placeholder: string;
      validation?: RegExp;
    }[];
  };
  onReady: (identifier: string) => void;
}> = ({ plug, onReady }) => {
  const { allIntegrations, integration } = useIntegration();
  const t = useT();

  const { watch, setValue, control, register } = useSettings();
  const [load, setLoad] = useState(false);
  const val = watch(`plug--${plug.identifier}--integrations`);
  const active = watch(`plug--${plug.identifier}--active`);
  useEffect(() => {
    const timeoutId = setTimeout(() => {
      setLoad(true);
    }, 20);
    return () => clearTimeout(timeoutId);
  }, []);
  useEffect(() => {
    if (load) onReady(plug.identifier);
  }, [load, onReady, plug.identifier]);
  const [localValue, setLocalValue] = useState<Integrations[]>(
    (val || []).map((p: any) => ({
      ...p,
    }))
  );
  useEffect(() => {
    setValue(`plug--${plug.identifier}--integrations`, [...localValue]);
  }, [localValue, plug, setValue]);
  const [allowedIntegrations] = useState(
    allIntegrations.filter(
      (i) =>
        plug.pickIntegration.includes(i.identifier) && integration?.id !== i.id
    )
  );
  if (!load) {
    return null;
  }
  return (
    <div
      key={plug.title}
      className="flex flex-col gap-[10px] border-newTableBorder border p-[15px] rounded-lg"
    >
      <div className="flex items-center">
        <div className="flex-1">{plug.title}</div>
        <div>
          <Slider
            value={active ? 'on' : 'off'}
            onChange={(p) =>
              setValue(`plug--${plug.identifier}--active`, p === 'on')
            }
            fill={true}
            ariaLabel={plug.title}
          />
        </div>
      </div>
      <div className="w-full max-w-[600px] overflow-y-auto pb-[10px] text-[12px] flex flex-col gap-[10px]">
        {!allowedIntegrations.length ? (
          t('no_available_accounts', 'No available accounts')
        ) : (
          <div
            className={clsx(
              'flex flex-col gap-[10px]',
              !active && 'opacity-25 pointer-events-none'
            )}
          >
            <div>{plug.description}</div>
            <Select
              label={t('label_delay', 'Delay')}
              hideErrors={true}
              {...register(`plug--${plug.identifier}--delay`)}
            >
              {delayOptions.map((p) => (
                <option key={p.name} value={p.value}>
                  {p.name}
                </option>
              ))}
            </Select>
            {plug.fields.length > 0 && (
              <div className="flex flex-col gap-[10px]">
                {plug.fields.map((field) => (
                  <PlugField
                    key={field.name}
                    plugIdentifier={plug.identifier}
                    field={field}
                  />
                ))}
              </div>
            )}
            <div>
              {t('accounts_that_will_engage', 'Accounts that will engage:')}
            </div>
            <PickPlatforms
              hide={false}
              integrations={allowedIntegrations}
              selectedIntegrations={localValue}
              singleSelect={false}
              isMain={true}
              onChange={setLocalValue}
            />
          </div>
        )}
      </div>
    </div>
  );
};
