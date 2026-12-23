'use client';

import { FC, FormEvent, useCallback, useState } from 'react';
import { useCustomProviderFunction } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useProviderFunctionAction } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.action';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Input } from '@postmill-ai/react/form/input';
import { useDebouncedCallback } from 'use-debounce';
import { useWatch } from 'react-hook-form';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
export const Subreddit: FC<{
  onChange: (event: {
    target: {
      name: string;
      value: {
        id: string;
        subreddit: string;
        title: string;
        name: string;
        url: string;
        body: string;
        media: any[];
      };
    };
  }) => void;
  name: string;
}> = (props) => {
  const { onChange, name } = props;
  const t = useT();
  const state = useSettings();
  const split = name.split('.');
  const [loading, setLoading] = useState(false);
  // @ts-ignore
  const errors = state?.formState?.errors?.[split?.[0]]?.[split?.[1]]?.value;
  const [results, setResults] = useState([]);
  const func = useCustomProviderFunction();
  const {
    error: lookupError,
    loading: retrying,
    run,
    retry,
  } = useProviderFunctionAction();
  const value = useWatch({
    name,
  });
  const [searchValue, setSearchValue] = useState('');
  const setResult = (result: { id: string; name: string }) => async () => {
    setLoading(true);
    setSearchValue('');
    onChange({
      target: {
        name,
        value: {
          id: String(result.id),
          subreddit: result.name,
          title: '',
          name: '',
          url: '',
          body: '',
          media: [],
        },
      },
    });
    setLoading(false);
  };
  const setTitle = useCallback(
    (e: any) => {
      onChange({
        target: {
          name,
          value: {
            ...value,
            title: e.target.value,
          },
        },
      });
    },
    [value, name, onChange]
  );
  const setURL = useCallback(
    (e: any) => {
      onChange({
        target: {
          name,
          value: {
            ...value,
            url: e.target.value,
          },
        },
      });
    },
    [value, name, onChange]
  );
  const search = useDebouncedCallback(
    useCallback(
      async (e: FormEvent<HTMLInputElement>) => {
        setResults([]);
        const word = (e.target as HTMLInputElement).value;
        if (!word) {
          return;
        }
        await run(async () => {
          const results = await func.get('subreddits', { word });
          // @ts-ignore
          setResults(results);
        });
      },
      [func, run]
    ),
    500
  );
  return (
    <div className="bg-primary p-[20px]">
      {value?.subreddit ? (
        <>
          <Input
            error={errors?.subreddit?.message}
            disableForm={true}
            value={value.subreddit}
            readOnly={true}
            label={t('label_community', 'Community')}
            name="subreddit"
          />
          <Input
            error={errors?.title?.message}
            value={value.title}
            disableForm={true}
            label={t('title', 'Title')}
            name="title"
            onChange={setTitle}
          />
          <Input
            error={errors?.url?.message}
            value={value.url}
            label={t('url', 'URL')}
            name="url"
            disableForm={true}
            onChange={setURL}
          />
        </>
      ) : (
        <div className="relative">
          <Input
            placeholder={t('label_community', 'Community')}
            name="search"
            label={t('label_search_community', 'Search Community')}
            readOnly={loading}
            value={searchValue}
            error={errors?.message}
            disableForm={true}
            data-deferred-write
            onInput={async (e) => {
              // @ts-ignore
              setSearchValue(e.target.value);
              await search(e);
            }}
          />
          {!!results.length && !loading && (
            <div className="z-400 w-full absolute bg-input mt-[-20px] outline-hidden border-newTableBorder border">
              {results.map((r: { id: string; name: string }) => (
                <button
                  type="button"
                  onClick={setResult(r)}
                  key={r.id}
                  className="px-[16px] py-[5px] hover:bg-secondary cursor-pointer text-left w-full border-0 p-0 bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary"
                >
                  {r.name}
                </button>
              ))}
            </div>
          )}
          {lookupError && (
            <div className="mt-[12px]">
              <ProviderFunctionError
                error={lookupError}
                onRetry={retry}
                retrying={retrying}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
