'use client';

import React, { FC, useEffect, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import type { DesignTemplate } from './templates-panel';
import { DesignPreviewImage } from './design-preview-image';
import { GalleryPreviewFallback } from './gallery-card';

export const TemplatePreviewModal: FC<{
  templateId: string;
  templateName: string;
  fallbackThumbnail?: string;
}> = ({ templateId, templateName, fallbackThumbnail }) => {
  const fetch = useFetch();
  const t = useT();
  const [doc, setDoc] = useState<DesignerDoc>();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [templateLoading, setTemplateLoading] = useState(true);
  const [templateError, setTemplateError] = useState(false);
  const [templateAttempt, setTemplateAttempt] = useState(0);
  const [previewUrl, setPreviewUrl] = useState<string>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setTemplateLoading(true);
    setTemplateError(false);
    setDoc(undefined);
    setPreviewUrl(undefined);
    setPreviewError(false);
    setPreviewLoading(false);
    const load = async () => {
      try {
        const response = await fetch(`/media/design-templates/${templateId}`);
        if (!response.ok) throw new Error('Template load failed');
        const template = await response.json() as DesignTemplate;
        if (!active) return;
        setSelectedIndex(0);
        setDoc(template.doc as DesignerDoc);
      } catch {
        if (active) setTemplateError(true);
      } finally {
        if (active) setTemplateLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [fetch, templateAttempt, templateId]);

  useEffect(() => {
    if (!doc) return;
    let active = true;
    let objectUrl: string | undefined;
    setPreviewLoading(true);
    setPreviewError(false);
    setPreviewUrl(undefined);
    const load = async () => {
      try {
        const response = await fetch(
          `/media/design-templates/${templateId}/preview?outputIndex=${selectedIndex}`,
          { cache: 'default' },
        );
        if (!response.ok) throw new Error('Preview render failed');
        const blob = await response.blob();
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(objectUrl);
      } catch {
        if (active) setPreviewError(true);
      } finally {
        if (active) setPreviewLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [doc, fetch, previewAttempt, selectedIndex, templateId]);

  const outputs = doc?.outputs ?? [];
  const output = outputs[selectedIndex];
  const loading = templateLoading || previewLoading;
  const previewAlt = t('gallery_template_preview', '{{name}} preview', {
    name: templateName,
    interpolation: { escapeValue: false },
  });

  return (
    <div className="flex min-w-0 flex-col gap-[12px]">
      {output && (
        <div className="flex flex-wrap items-center justify-between gap-[10px]">
          <span className="rounded-full bg-btnPrimary/15 px-[10px] py-[5px] text-[11px] font-[500] text-btnPrimaryAccent">
            {output.name} · {output.width}×{output.height}
          </span>
          {outputs.length > 1 && (
            <OverflowTabs
              items={outputs.map((item, index) => ({ key: String(index), label: item.name }))}
              activeKey={String(selectedIndex)}
              onSelect={(key) => setSelectedIndex(Number(key))}
              variant="outline"
              semantics="tabs"
              ariaLabel={t('templates_panel_more_formats', 'More formats')}
              listAriaLabel={t('templates_panel_preview_formats', 'Preview formats')}
            />
          )}
        </div>
      )}
      {(templateError || previewError) && (
        <div className="flex flex-wrap items-center justify-between gap-[8px]">
          <div role="alert" className="text-[12px] text-dangerText">
            {templateError
              ? t('templates_panel_preview_load_failed', 'Could not load this template.')
              : t('templates_panel_preview_render_failed', 'Could not render a sharp preview.')}
          </div>
          <Button
            secondary
            className="h-[32px] px-[12px] text-[12px]"
            onClick={() => templateError
              ? setTemplateAttempt((value) => value + 1)
              : setPreviewAttempt((value) => value + 1)}
          >
            {t('try_again', 'Try again')}
          </Button>
        </div>
      )}
      <div
        role="tabpanel"
        aria-label={previewAlt}
        className="flex h-[70vh] max-h-[720px] min-h-[320px] w-full items-center justify-center overflow-hidden rounded-[8px] border border-studioBorder bg-designerCanvas"
      >
        {loading ? (
          <div role="status" className="text-[12px] text-white/70">
            {t('designer_rendering_preview', 'Rendering preview…')}
          </div>
        ) : (
          <DesignPreviewImage
            key={selectedIndex}
            src={previewUrl || ((templateError || previewError) ? fallbackThumbnail : undefined)}
            alt={previewAlt}
            className="h-full w-full object-contain"
            fallback={<GalleryPreviewFallback />}
          />
        )}
      </div>
    </div>
  );
};
