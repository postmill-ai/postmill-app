'use client';

import React, { FC, useEffect, useMemo } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useMediaDirectory } from '@postmill-ai/react/helpers/use.media.directory';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { useShallow } from 'zustand/react/shallow';
import {
  designAttachmentKey,
  designProviderName,
  designSelectionKey,
  hasDesignChannelPresets,
  matchDesignFormat,
  type DesignMedia,
} from '@postmill-ai/frontend/components/composer/design-format-matching';
import { useDesignExportedFormats } from '@postmill-ai/frontend/components/composer/use-design-exported-formats';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';

const DesignFormatAttachmentCard: FC<{
  valueId: string;
  media: DesignMedia;
  data: DesignExportedFormatsResponse;
  onRemove: () => void;
}> = ({ valueId, media, data, onRemove }) => {
  const t = useT();
  const modals = useModals();
  const mediaDirectory = useMediaDirectory();
  const {
    selectedIntegrations,
    internal,
    manualSelections,
    channelPostTypes,
    setDesignManualSelection,
  } = useLaunchStore(useShallow((state) => ({
    selectedIntegrations: state.selectedIntegrations,
    internal: state.internal,
    manualSelections: state.designManualSelections,
    channelPostTypes: state.channelPostTypes,
    setDesignManualSelection: state.setDesignManualSelection,
  })));
  const attachmentKey = designAttachmentKey(valueId, media.id);

  const channels = useMemo(() => {
    const internalIds = internal.map((item) => item.integration.id);
    return selectedIntegrations.filter(
      (selected) =>
        hasDesignChannelPresets(selected.integration.identifier) &&
        !internalIds.includes(selected.integration.id)
    );
  }, [selectedIntegrations, internal]);

  if (!data?.design) return null;

  const openFormatPicker = (integrationId: string, channelName: string) => {
    modals.openModal({
      title: t('designer_change_format_for', 'Change format for {{channel}}', { channel: channelName }),
      children: (close) => (
        <div className="flex flex-col gap-[12px]">
          {data.formats.map((format) => (
            <Button
              key={format.outputId}
              secondary={manualSelections[designSelectionKey(attachmentKey, integrationId)] !== format.outputId}
              onClick={() => {
                setDesignManualSelection(attachmentKey, integrationId, format.outputId);
                close();
              }}
            >
              <span className="flex w-full items-center justify-between gap-[16px]">
                <span>{format.name}</span>
                <span>{format.width}×{format.height}</span>
              </span>
            </Button>
          ))}
          <Button
            secondary
            onClick={() => {
              setDesignManualSelection(attachmentKey, integrationId);
              close();
            }}
          >
            {t('designer_use_automatic_format', 'Use automatic match')}
          </Button>
        </div>
      ),
    });
  };

  const matches = channels.map((selected) => {
    const integration = selected.integration;
    const postType = channelPostTypes[integration.id] || selected.settings?.post_type;
    const match = matchDesignFormat(
      data,
      integration.identifier,
      postType,
      manualSelections[designSelectionKey(attachmentKey, integration.id)],
    );
    return { integration, match, platform: designProviderName(integration.identifier) };
  });
  const allMatched = matches.length > 0 && matches.every(({ match }) => match);
  const matchedCount = matches.filter(({ match }) => match).length;

  return (
    <div className="mx-[12px] mb-[12px] rounded-[12px] border border-newTableBorder bg-newBgColorInner p-[12px] text-textColor">
      <div className="flex flex-wrap items-center gap-[8px] rounded-full bg-btnPrimary/10 px-[12px] py-[8px]">
        <span className="text-[12px] font-[600] text-btnPrimaryAccent">
          {t('postmill_design', 'Postmill design')}
        </span>
        <span className="text-[13px] font-[600]">{data.design.name}</span>
        <span className="text-[12px] text-newTableText">
          {t('designer_n_formats_matched', '{{count}} platform formats matched', { count: matchedCount })}
        </span>
        <a
          href={`/media/designer?designId=${data.design.id}`}
          target="_blank"
          rel="noreferrer"
          className="text-[12px] font-[600] text-btnPrimaryAccent underline"
        >
          {t('open_in_designer', 'Open in Designer')}
        </a>
        <Button secondary className="ms-auto min-h-[28px] px-[8px] py-[2px]" onClick={onRemove}>
          {t('remove_design', 'Remove design')}
        </Button>
      </div>

      <div className="mt-[12px] flex flex-col gap-[10px]">
        {matches.map(({ integration, match, platform }) => (
          <div key={integration.id} className="flex flex-wrap items-center gap-[12px] border-b border-newSep pb-[10px] last:border-0 last:pb-0">
            {match ? (
              <>
                <div
                  className="h-[72px] shrink-0 overflow-hidden rounded-[6px] border border-newTableBorder bg-newBgColor"
                  style={{ aspectRatio: `${match.format.width}/${match.format.height}` }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- organization-controlled media URL */}
                  <img
                    src={mediaDirectory.set(match.format.file.path)}
                    alt={match.format.name}
                    className="h-full w-full object-contain"
                  />
                </div>
                <div className="min-w-[140px] flex-1">
                  <div className="text-[13px] font-[600]">{platform} → {match.format.name}</div>
                  <div className="text-[12px] text-newTableText">
                    {match.format.width}×{match.format.height} · {integration.name}
                    {match.manual ? ` · ${t('designer_manual_format', 'manual selection')}` : ''}
                  </div>
                </div>
                <Button secondary onClick={() => openFormatPicker(integration.id, platform)}>
                  {t('change_format', 'Change format')}
                </Button>
              </>
            ) : (
              <div className="flex flex-1 flex-wrap items-center gap-[8px] text-[13px]">
                <span className="font-[600]">{t('good_to_check', 'Good to check')}</span>
                <span>
                  {t('designer_platform_has_no_format', '{{platform}} has no format yet in this design.', { platform })}
                </span>
                <a
                  href={`/media/designer?designId=${data.design!.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-[600] text-btnPrimaryAccent underline"
                >
                  {t('designer_add_platform_format', 'Add {{platform}} format', { platform })}
                </a>
              </div>
            )}
          </div>
        ))}
      </div>

      {allMatched && (
        <div className="mt-[12px] text-[12px] text-newTableText">
          {t('designer_every_platform_fits', 'Every platform uses a format that fits. Nothing gets cropped.')}
        </div>
      )}
    </div>
  );
};

export const DesignFormatAttachments: FC<{
  valueId: string;
  media: DesignMedia[];
  onRemove: (mediaId: string) => void;
}> = ({ valueId, media, onRemove }) => {
  const { data, error } = useDesignExportedFormats(
    media.map((item) => item.id)
  );
  const setDesignAttachment = useLaunchStore((state) => state.setDesignAttachment);
  const setDesignFormatReadiness = useLaunchStore(
    (state) => state.setDesignFormatReadiness
  );

  useEffect(() => {
    setDesignFormatReadiness(valueId, !media.length || !!(data || error));
  }, [data, error, media.length, setDesignFormatReadiness, valueId]);

  useEffect(() => {
    if (!data) return;
    for (const item of media) {
      setDesignAttachment(
        designAttachmentKey(valueId, item.id),
        data.results[item.id] ?? null,
      );
    }
  }, [data, media, setDesignAttachment, valueId]);

  if (!data) return null;
  return (
    <>
      {media.map((item) => {
        const catalog = data.results[item.id];
        if (!catalog?.design) return null;
        return (
          <DesignFormatAttachmentCard
            key={item.id}
            valueId={valueId}
            media={item}
            data={catalog}
            onRemove={() => onRemove(item.id)}
          />
        );
      })}
    </>
  );
};
