'use client';

import { EventEmitter } from 'events';
import React, {
  FC,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { TopTitle } from '@postmill-ai/frontend/components/launches/helpers/top.title.component';
import dayjs from 'dayjs';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import removeMd from 'remove-markdown';
import Image from 'next/image';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { newDayjs } from '@postmill-ai/frontend/components/layout/set.timezone';
import { useModalFocusTrap } from '@postmill-ai/frontend/components/layout/modal-focus';
const postUrlEmitter = new EventEmitter();
export const ShowPostSelector = () => {
  const [showPostSelector, setShowPostSelector] = useState(false);
  const [callback, setCallback] = useState<{
    callback: (tag: string | null) => void;
  } | null>(null);
  const [date, setDate] = useState(newDayjs());
  const handleShow = useCallback(
    (params: { date: dayjs.Dayjs; callback: (url: string | null) => void }) => {
      setCallback(params);
      setDate(params.date);
      setShowPostSelector(true);
    },
    [],
  );

  useEffect(() => {
    postUrlEmitter.on('show', handleShow);
    return () => {
      setShowPostSelector(false);
      setCallback(null);
      setDate(newDayjs());
      postUrlEmitter.off('show', handleShow);
    };
  }, [handleShow]);
  const close = useCallback(() => {
    setShowPostSelector(false);
    setCallback(null);
    setDate(newDayjs());
  }, []);
  if (!showPostSelector) {
    return <></>;
  }
  return (
    <PostSelector onClose={close} onSelect={callback?.callback!} date={date} />
  );
};
export const showPostSelector = (date: dayjs.Dayjs) => {
  return new Promise<string | null>((resolve) => {
    postUrlEmitter.emit('show', {
      date,
      callback: (tag: string | null) => {
        resolve(tag);
      },
    });
  });
};
export const useShowPostSelector = (day: dayjs.Dayjs) => {
  return useCallback(() => {
    return showPostSelector(day);
  }, [day]);
};
export const PostSelector: FC<{
  onClose: () => void;
  onSelect: (tag: string | null) => void;
  only?: 'article' | 'social';
  noModal?: boolean;
  date: dayjs.Dayjs;
}> = (props) => {
  const { onClose, onSelect, only, date, noModal } = props;
  const fetch = useFetch();
  const requestDate = date.utc().format('YYYY-MM-DDTHH:mm:00');
  const fetchOldPosts = useCallback(() => {
    return fetch(
      '/posts/old?date=' + requestDate,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      },
    )
      .then((res) => res.json())
      .then((body) => {
        if (!Array.isArray(body)) {
          throw new Error('Unexpected earlier-posts response');
        }
        return body;
      });
  }, [requestDate, fetch]);
  const cancel = useCallback(() => {
    onSelect(null);
    onClose();
  }, [onClose, onSelect]);
  const dialogRef = useModalFocusTrap(!noModal);
  const backdropMouseDown = useRef(false);
  const titleId = useId();

  useEffect(() => {
    if (noModal) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [cancel, noModal]);

  const select = useCallback(
    (id: string) => () => {
      onSelect(`(post:${id})`);
      onClose();
    },
    [onClose, onSelect],
  );
  const {
    data: loadData,
    error,
    isLoading,
  } = useSWR(['old-posts', requestDate], fetchOldPosts);
  const loadFailed = !!error;
  const data = useMemo(() => {
    if (!Array.isArray(loadData)) {
      return undefined;
    }
    if (!only) {
      return loadData;
    }
    return loadData.filter((p: any) => p.integration.type === only);
  }, [loadData, only]);

  const t = useT();
  const formattedDate = date.format(
    t('post_selector_date_format', 'DD/MM/YYYY HH:mm:ss'),
  );

  return (
    <>
      {(!noModal || data?.length > 0) && (
        <div
          ref={dialogRef}
          role={noModal ? undefined : 'dialog'}
          aria-modal={noModal ? undefined : true}
          aria-labelledby={noModal ? undefined : titleId}
          tabIndex={noModal ? undefined : -1}
          onKeyDown={
            noModal
              ? undefined
              : (event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  event.stopPropagation();
                  cancel();
                }
          }
          onMouseDown={
            noModal
              ? undefined
              : (event) => {
                  backdropMouseDown.current = event.target === event.currentTarget;
                }
          }
          onClick={
            noModal
              ? undefined
              : (event) => {
                  if (
                    backdropMouseDown.current &&
                    event.target === event.currentTarget
                  ) {
                    cancel();
                  }
                  backdropMouseDown.current = false;
                }
          }
          className={
            !noModal
              ? 'text-textColor fixed start-0 top-0 bg-primary/80 z-300 w-full h-full p-[60px] animate-fade outline-hidden'
              : ''
          }
        >
          <div
            className={
              !noModal
                ? 'flex flex-col w-full max-w-[1200px] mx-auto h-full bg-newBgColorInner border-newTableBorder border-2 rounded-xl pb-[20px] px-[20px] relative'
                : ''
            }
          >
            {!noModal && (
              <div className="flex">
                <div className="flex-1" id={titleId}>
                  <TopTitle
                    title={t(
                      'select_post_before',
                      'Select Post Before {{date}}',
                      {
                        date: formattedDate,
                      },
                    )}
                  />
                </div>
                <button
                  onClick={cancel}
                  aria-label={t('close', 'Close')}
                  className="outline-hidden absolute inset-e-[20px] top-[20px] mantine-UnstyledButton-root mantine-ActionIcon-root bg-primary hover:bg-tableBorder cursor-pointer mantine-Modal-close mantine-1dcetaa"
                  type="button"
                >
                  <svg
                    viewBox="0 0 15 15"
                    fill="none"
                    xmlns="http://www.w3.org/2000/svg"
                    width="16"
                    height="16"
                    aria-hidden="true"
                  >
                    <path
                      d="M11.7816 4.03157C12.0062 3.80702 12.0062 3.44295 11.7816 3.2184C11.5571 2.99385 11.193 2.99385 10.9685 3.2184L7.50005 6.68682L4.03164 3.2184C3.80708 2.99385 3.44301 2.99385 3.21846 3.2184C2.99391 3.44295 2.99391 3.80702 3.21846 4.03157L6.68688 7.49999L3.21846 10.9684C2.99391 11.193 2.99391 11.557 3.21846 11.7816C3.44301 12.0061 3.80708 12.0061 4.03164 11.7816L7.50005 8.31316L10.9685 11.7816C11.193 12.0061 11.5571 11.557 11.7816 11.7816L8.31322 7.49999L11.7816 4.03157Z"
                      fill="currentColor"
                      fillRule="evenodd"
                      clipRule="evenodd"
                    ></path>
                  </svg>
                </button>
              </div>
            )}
            {!noModal && isLoading && (
              <div role="status" className="mt-[20px] text-newTableText">
                {t('loading_ellipsis', 'Loading…')}
              </div>
            )}
            {!noModal && loadFailed && !isLoading && (
              <div role="alert" className="mt-[20px] text-dangerText">
                {t(
                  'could_not_load_earlier_posts',
                  "Couldn't load earlier posts",
                )}
              </div>
            )}
            {!noModal && !isLoading && !loadFailed && data?.length === 0 && (
              <div className="mt-[20px] text-newTableText">
                {t('no_posts_before', 'No posts before {{date}}', {
                  date: formattedDate,
                })}
              </div>
            )}
            {!!data && data.length > 0 && (
              <div className="mt-[10px]">
                <div className="flex flex-row flex-wrap gap-[10px]">
                  {data.map((p: any) => (
                    <button
                      type="button"
                      onClick={select(p.id)}
                      className="m-0 p-0 border-0 bg-transparent cursor-pointer overflow-hidden flex gap-[20px] flex-col w-[200px] h-[200px] text-ellipsis p-3 border border-newTableBorder rounded-[8px] hover:bg-primary text-left bg-secondary"
                      key={p.id}
                    >
                      <div className="flex gap-[10px] items-center">
                        <div className="relative">
                          {/* eslint-disable-next-line @next/next/no-img-element -- external channel avatar */}
                          <img
                            alt=""
                            src={p.integration.picture}
                            className="w-[32px] h-[32px] rounded-full"
                          />
                          <Image
                            alt=""
                            className="w-[20px] h-[20px] rounded-full absolute z-10 bottom-[-5px] inset-e-[-5px] border border-newTableBorder"
                            src={
                              `/icons/platforms/` +
                              p?.integration?.providerIdentifier +
                              '.png'
                            }
                            width={20}
                            height={20}
                          />
                        </div>
                        <div>{p.integration.name}</div>
                      </div>
                      <div className="flex-1">{removeMd(p.content)}</div>
                      <div>
                        {t('status_label', 'Status:')}
                        {
                          t(
                            `post_state_${p.state.toLowerCase()}`,
                            p.state,
                          ) as string
                        }
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
