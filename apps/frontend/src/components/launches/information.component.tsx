'use client';

import React, {
  FC,
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import clsx from 'clsx';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { hasLinks } from '@postmill-ai/helpers/utils/strip.links';
import { getChannelPlatformName } from '@postmill-ai/frontend/components/shared/channel-platform-label';

const Valid: FC = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
    >
      <path
        d="M6 7.33333L8 9.33333L14.6667 2.66667M10.6667 2H5.2C4.0799 2 3.51984 2 3.09202 2.21799C2.71569 2.40973 2.40973 2.71569 2.21799 3.09202C2 3.51984 2 4.07989 2 5.2V10.8C2 11.9201 2 12.4802 2.21799 12.908C2.40973 13.2843 2.71569 13.5903 3.09202 13.782C3.51984 14 4.07989 14 5.2 14H10.8C11.9201 14 12.4802 14 12.908 13.782C13.2843 13.5903 13.5903 13.2843 13.782 12.908C14 12.4802 14 11.9201 14 10.8V8"
        stroke="#00EB75"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

const Invalid: FC<{ className?: string }> = ({ className }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      className={className}
    >
      <g clipPath="url(#clip0_2482_97670)">
        <path
          d="M8.00049 6.00015V8.66682M8.00049 11.3335H8.00715M7.07737 2.59464L1.59411 12.0657C1.28997 12.591 1.1379 12.8537 1.16038 13.0693C1.17998 13.2573 1.2785 13.4282 1.4314 13.5394C1.60671 13.6668 1.91022 13.6668 2.51723 13.6668H13.4837C14.0908 13.6668 14.3943 13.6668 14.5696 13.5394C14.7225 13.4282 14.821 13.2573 14.8406 13.0693C14.8631 12.8537 14.711 12.591 14.4069 12.0657L8.92361 2.59463C8.62056 2.07119 8.46904 1.80947 8.27135 1.72157C8.09892 1.64489 7.90206 1.64489 7.72962 1.72157C7.53193 1.80947 7.38041 2.07119 7.07737 2.59464Z"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <defs>
        <clipPath id="clip0_2482_97670">
          <rect width="16" height="16" fill="currentColor" />
        </clipPath>
      </defs>
    </svg>
  );
};

const formatCharacterCount = (value: number) => value.toLocaleString();
const MAX_INLINE_COUNTERS = 2;
const MAX_UNCOMPACTED_COUNTERS = 3;

const CharacterCounter: FC<{
  platformName: string;
  totalChars: number;
  limit: number;
  isOverLimit: boolean;
  single?: boolean;
  useLightText?: boolean;
}> = ({
  platformName,
  totalChars,
  limit,
  isOverLimit,
  single = false,
  useLightText = false,
}) => (
  <div
    data-testid="character-counter"
    data-over-limit={isOverLimit}
    className={clsx(
      'whitespace-nowrap text-[10px] font-[600] tabular-nums',
      useLightText ? 'text-white' : isOverLimit && 'text-dangerText'
    )}
  >
    {platformName}
    {single ? ': ' : ' '}
    {formatCharacterCount(totalChars)} / {formatCharacterCount(limit)}
  </div>
);

export const InformationComponent: FC<{
  chars: Record<string, number>;
  totalChars: number;
  totalAllowedChars: number;
  isPicture: boolean;
  text?: string;
}> = ({ totalChars, totalAllowedChars, chars, isPicture, text }) => {
  const t = useT();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsDismissed, setDetailsDismissed] = useState(false);
  const [detailsBottom, setDetailsBottom] = useState(0);
  const detailsId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const { isGlobal, selectedIntegrations, internal, currentIntegration } =
    useLaunchStore(
      useShallow((state) => ({
        isGlobal: state.current === 'global',
        selectedIntegrations: state.selectedIntegrations,
        internal: state.internal,
        currentIntegration:
          state.integrations.find((p) => p.id === state.current) ||
          state.selectedIntegrations.find((p) => p.integration.id === state.current)
            ?.integration,
      }))
    );

  const stripLinkNames = useMemo(() => {
    if (!hasLinks(text)) {
      return [] as string[];
    }

    if (!isGlobal) {
      return currentIntegration?.stripLinks ? [currentIntegration.name] : [];
    }

    return selectedIntegrations
      .filter((p) => p.integration.stripLinks)
      .map((p) => p.integration.name);
  }, [text, isGlobal, currentIntegration, selectedIntegrations]);

  const showStripLinkWarning = stripLinkNames.length > 0;
  const isEmpty = !isPicture && !totalChars;

  const channelCounters = useMemo(
    () =>
      selectedIntegrations.map((p) => {
        const isInternal = internal.some(
          (a) => a.integration.id === p.integration.id
        );
        const limit = chars?.[p.integration.id] || 0;

        return {
          integration: p.integration,
          platformName: getChannelPlatformName(p.integration),
          limit,
          isInternal,
          isOverLimit: !isInternal && totalChars > limit,
        };
      }),
    [selectedIntegrations, internal, chars, totalChars]
  );

  const inlineChannelCounters = useMemo(() => {
    const externalChannels = channelCounters
      .map((channel, index) => ({ channel, index }))
      .filter(({ channel }) => !channel.isInternal);

    if (externalChannels.length <= MAX_UNCOMPACTED_COUNTERS) {
      return externalChannels.map(({ channel }) => channel);
    }

    return externalChannels
      .sort(
        (a, b) =>
          a.channel.limit - b.channel.limit || a.index - b.index
      )
      .slice(0, MAX_INLINE_COUNTERS)
      .map(({ channel }) => channel);
  }, [channelCounters]);
  const hiddenCounterCount =
    channelCounters.filter((channel) => !channel.isInternal).length -
    inlineChannelCounters.length;

  const isSingleChannelOverLimit =
    !isGlobal && totalChars > totalAllowedChars;
  const hasGlobalOverLimit =
    isGlobal && channelCounters.some((channel) => channel.isOverLimit);
  const isValid =
    !showStripLinkWarning &&
    !isSingleChannelOverLimit &&
    !hasGlobalOverLimit;
  const hasRedBackground =
    showStripLinkWarning || isSingleChannelOverLimit;
  const showDetails =
    (isGlobal && selectedIntegrations.length > 0) || isEmpty || !isValid;

  useEffect(() => {
    if (!detailsOpen) {
      return;
    }

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setDetailsOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDetailsOpen(false);
        setDetailsDismissed(true);
        detailsTriggerRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [detailsOpen]);

  const toggleDetails = () => {
    setDetailsDismissed(detailsOpen);
    if (!detailsOpen) {
      const top = containerRef.current?.getBoundingClientRect().top;
      if (typeof top === 'number') {
        setDetailsBottom(window.innerHeight - top + 5);
      }
    }
    setDetailsOpen(!detailsOpen);
  };

  const validityTooltip = useMemo(() => {
    const reasons: string[] = [];

    if (!isPicture && !totalChars) {
      reasons.push(
        t(
          'your_post_should_have_at_least_one_character_or_one_image',
          'Your post should have at least one character or one image.'
        )
      );
    }

    if (showStripLinkWarning) {
      reasons.push(
        `${t('links_will_be_removed_from', 'Links will be removed from')}: ${stripLinkNames.join(', ')}`
      );
    }

    const overLimitNames = isGlobal
      ? channelCounters
          .filter((channel) => !channel.isInternal && channel.isOverLimit)
          .map((channel) => channel.integration.name)
      : totalChars > totalAllowedChars
        ? [currentIntegration?.name].filter(Boolean)
        : [];

    const isOverLimit =
      overLimitNames.length > 0 || isSingleChannelOverLimit;

    if (isOverLimit) {
      reasons.push(
        `${t('post_is_too_long', 'post is too long, please fix it')}${overLimitNames.length ? `: ${overLimitNames.join(', ')}` : ''}`
      );
    }

    return reasons.length
      ? reasons.join(' ')
      : t('ready_to_post', 'Ready to post');
  }, [
    channelCounters,
    currentIntegration,
    isGlobal,
    isPicture,
    isSingleChannelOverLimit,
    showStripLinkWarning,
    stripLinkNames,
    t,
    totalAllowedChars,
    totalChars,
  ]);

  return (
    <div
      ref={containerRef}
      data-testid="character-information"
      className={clsx(
        'group rounded-[6px] gap-[4px] h-[30px] px-[6px] flex justify-center items-center relative min-w-0 max-w-full',
        hasRedBackground
          ? 'bg-[#FF3F3F] text-white'
          : 'border border-newColColor'
      )}
    >
      <span
        role="img"
        aria-label={validityTooltip}
        data-tooltip-id="tooltip"
        data-tooltip-content={validityTooltip}
        className="flex items-center"
      >
        {isValid ? (
          <Valid />
        ) : (
          <Invalid className={clsx(!hasRedBackground && 'text-dangerText')} />
        )}
      </span>

      {!isGlobal && currentIntegration && (
        <CharacterCounter
          platformName={getChannelPlatformName(currentIntegration)}
          totalChars={totalChars}
          limit={totalAllowedChars}
          isOverLimit={isSingleChannelOverLimit}
          single
          useLightText={hasRedBackground}
        />
      )}
      {isGlobal && (
        <div className="flex min-w-0 items-center gap-[12px]">
          {inlineChannelCounters.map((channel) => (
            <CharacterCounter
              key={channel.integration.id}
              platformName={channel.platformName}
              totalChars={totalChars}
              limit={channel.limit}
              isOverLimit={channel.isOverLimit}
              useLightText={hasRedBackground}
            />
          ))}
        </div>
      )}
      {showDetails && isGlobal && (
        <button
          ref={detailsTriggerRef}
          type="button"
          aria-label={t('more_channels', 'More channels')}
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onMouseEnter={() => setDetailsDismissed(false)}
          onClick={toggleDetails}
          className="flex shrink-0 cursor-pointer items-center gap-[2px] text-[10px] font-[600]"
        >
          {hiddenCounterCount > 0 && <span>+{hiddenCounterCount}</span>}
          <svg
            className={clsx(
              'group-hover:rotate-180',
              detailsOpen && 'rotate-180',
              hasRedBackground && 'text-white'
            )}
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
          >
            <path
              d="M5.4563 6L10.5437 6C10.9494 6 11.1526 6.56798 10.8657 6.90016L8.32201 9.84556C8.14417 10.0515 7.85583 10.0515 7.67799 9.84556L5.13429 6.90016C4.84741 6.56798 5.05059 6 5.4563 6Z"
              fill="currentColor"
            />
          </svg>
        </button>
      )}
      {showDetails && !isGlobal && (
        <svg
          className={clsx(
            'group-hover:rotate-180',
            hasRedBackground && 'text-white'
          )}
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
        >
          <path
            d="M5.4563 6L10.5437 6C10.9494 6 11.1526 6.56798 10.8657 6.90016L8.32201 9.84556C8.14417 10.0515 7.85583 10.0515 7.67799 9.84556L5.13429 6.90016C4.84741 6.56798 5.05059 6 5.4563 6Z"
            fill="currentColor"
          />
        </svg>
      )}
      {showDetails && (
        <div
          id={detailsId}
          data-testid="character-details"
          style={detailsOpen ? { bottom: detailsBottom } : undefined}
          className={clsx(
            'z-300 rounded-[12px] bg-newBgColorInner p-[12px] flex-col w-max max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] overflow-y-auto',
            detailsOpen
              ? 'flex fixed end-[12px]'
              : clsx(
                  'hidden absolute end-0 bottom-full mb-[5px]',
                  !detailsDismissed && 'group-hover:flex'
                ),
            isValid ? 'border border-newColColor' : 'border border-dangerText'
          )}
        >
          {isEmpty && (
            <div
              className={clsx(
                'text-sm text-dangerText whitespace-normal',
                isGlobal && selectedIntegrations.length && 'mb-[12px]'
              )}
            >
              {t(
                'your_post_should_have_at_least_one_character_or_one_image',
                'Your post should have at least one character or one image.'
              )}
            </div>
          )}
          {isGlobal && (
            <div className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] text-[14px] font-[500] gap-[8px] items-center">
              {channelCounters.map((channel) => (
                <Fragment key={channel.integration.id}>
                  <div>
                    <SafeImage
                      src={`/icons/platforms/${channel.integration.identifier}.png`}
                      alt={channel.platformName}
                      className="rounded-[4px] w-[16px] h-[16px] min-w-[16px] min-h-[16px]"
                      width={16}
                      height={16}
                    />
                  </div>
                  <div
                    className={clsx(
                      'min-w-0 break-words',
                      channel.isOverLimit && 'text-dangerText'
                    )}
                  >
                    {channel.platformName} ({channel.integration.name}):
                  </div>
                  <div
                    className={clsx(
                      'whitespace-nowrap tabular-nums',
                      channel.isOverLimit && 'text-dangerText'
                    )}
                  >
                    {channel.isInternal
                      ? t('internal_edit', 'Internal Edit')
                      : `${formatCharacterCount(totalChars)} / ${formatCharacterCount(channel.limit)}`}
                  </div>
                </Fragment>
              ))}
            </div>
          )}
          {showStripLinkWarning && (
            <div
              className={clsx(
                'text-sm text-dangerText whitespace-normal',
                ((isGlobal && selectedIntegrations.length) || isEmpty) &&
                  'mt-[12px]'
              )}
            >
              {t('links_will_be_removed_from', 'Links will be removed from')}:{' '}
              {stripLinkNames.join(', ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
