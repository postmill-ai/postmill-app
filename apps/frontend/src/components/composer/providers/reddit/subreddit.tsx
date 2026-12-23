'use client';

import { FC, FormEvent, useCallback, useMemo, useState } from 'react';
import { useCustomProviderFunction } from '@postmill-ai/frontend/components/launches/helpers/use.custom.provider.function';
import { useProviderFunctionAction } from '@postmill-ai/frontend/components/launches/helpers/use.provider.function.action';
import { ProviderFunctionError } from '@postmill-ai/frontend/components/composer/providers/shared/provider-function-error';
import { Input } from '@postmill-ai/react/form/input';
import { useDebouncedCallback } from 'use-debounce';
import { Button } from '@postmill-ai/react/form/button';
import clsx from 'clsx';
import { useWatch } from 'react-hook-form';
import { Select } from '@postmill-ai/react/form/select';
import { useSettings } from '@postmill-ai/frontend/components/launches/helpers/use.values';
import { Canonical } from '@postmill-ai/react/form/canonical';
import { useIntegration } from '@postmill-ai/frontend/components/launches/helpers/use.integration';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShowPostSelector } from '@postmill-ai/frontend/components/post-url-selector/post.url.selector';
export const RenderOptions: FC<{
  options: Array<'self' | 'link' | 'media'>;
  onClick: (current: 'self' | 'link' | 'media') => void;
  value: 'self' | 'link' | 'media';
}> = (props) => {
  const { options, onClick, value } = props;
  const mapValues = useMemo(() => {
    return options?.map((p) => ({
      children: (
        <>
          {p === 'self'
            ? 'Post'
            : p === 'link'
            ? 'Link'
            : p === 'media'
            ? 'Media'
            : ''}
        </>
      ),
      id: p,
      onClick: () => onClick(p),
    })) || [];
  }, [options, onClick]);
  return (
    <div className="flex">
      {mapValues.map((p) => (
        <Button
          className={clsx('flex-1', p.id !== value && 'bg-secondary')}
          key={p.id}
          {...p}
        />
      ))}
    </div>
  );
};
export const Subreddit: FC<{
  onChange: (event: {
    target: {
      name: string;
      value: {
        id: string;
        name: string;
      };
    };
  }) => void;
  name: string;
}> = (props) => {
  const { onChange, name } = props;
  const state = useSettings();
  const t = useT();

  const { date } = useIntegration();
  const postSelector = useShowPostSelector(date);
  const dummy = useLaunchStore((state) => state.dummy);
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
    await run(async () => {
      const restrictions = await func.get('restrictions', {
        subreddit: result.name,
      });
      onChange({
        target: {
          name,
          value: {
            ...restrictions,
            type: restrictions.allow[0],
            media: [],
          },
        },
      });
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
    [name, onChange, value]
  );
  const setType = useCallback(
    (e: string) => {
      onChange({
        target: {
          name,
          value: {
            ...value,
            type: e,
          },
        },
      });
    },
    [name, onChange, value]
  );
  const setMedia = useCallback(
    (e: any) => {
      onChange({
        target: {
          name,
          value: {
            ...value,
            media: e.target.value.map((p: any) => p),
          },
        },
      });
    },
    [name, onChange, value]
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
    [name, onChange, value]
  );
  const setFlair = useCallback(
    (e: any) => {
      onChange({
        target: {
          name,
          value: {
            ...value,
            flair: value.flairs.find((p: any) => p.id === e.target.value),
          },
        },
      });
    },
    [name, onChange, value]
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
            label={t('subreddit', 'Subreddit')}
            name="subreddit"
          />
          <div className="mb-[12px]">
            <RenderOptions
              value={value.type}
              options={value.allow}
              onClick={setType}
            />
          </div>
          <Input
            error={errors?.title?.message}
            value={value.title}
            disableForm={true}
            label={t('title', 'Title')}
            name="title"
            onChange={setTitle}
          />
          <Select
            error={errors?.flair?.message}
            onChange={setFlair}
            value={value?.flair?.id}
            disableForm={true}
            label={t('flair', 'Flair')}
            name="flair"
          >
            <option value="">{t('select_flair', '--Select Flair--')}</option>
            {value?.flairs?.map((f: any) => (
              <option key={f.name} value={f.id}>
                {f.name}
              </option>
            ))}
          </Select>
          {value.type === 'link' && (
            <Canonical
              date={date}
              postSelector={postSelector}
              error={errors?.url?.message}
              value={value.url}
              label={t('url', 'URL')}
              name="url"
              disableForm={true}
              onChange={setURL}
            />
          )}
        </>
      ) : (
        <div className="relative">
          <Input
            placeholder={t('subreddit_placeholder', '/r/selfhosted')}
            name="search"
            label={t('search_subreddit', 'Search Subreddit')}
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
            <div className="z-400 w-full absolute bg-input mt-[-20px] outline-hidden border-newTableBorder border cursor-pointer">
              {results.map((r: { id: string; name: string }) => (
                <button
                  type="button"
                  onClick={setResult(r)}
                  key={r.id}
                  className="px-[16px] py-[5px] hover:bg-secondary cursor-pointer text-left w-full border-0 bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-btnPrimary"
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
