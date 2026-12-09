'use client';

import React, { FC, useEffect, useState } from 'react';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';
import { PanelRightCloseIcon } from '@postmill-ai/frontend/components/ui/icons';
import { AiPanel } from './panels/ai-panel';
import { BrandPanel } from './panels/brand-panel';
import { CanvasInspector } from './panels/canvas-inspector';
import { ElementsPanel } from './panels/elements-panel';
import { InspectorPanel } from './panels/inspector-panel';
import { LayersActions } from './panels/layers-actions';
import { LayersPanel } from './panels/layers-panel';
import type { InsertDesignerMedia } from './use-designer-media-insertion';

export type WorkspaceTab = 'inspector' | 'layers' | 'elements' | 'brand' | 'ai';

// Width of the docked desktop workspace panel. DesignerCanvas subtracts this
// from the available canvas width while the panel is open, so the two must
// stay in sync (the panel's w-[320px] class below).
export const DOCKED_WORKSPACE_WIDTH = 320;

export interface DesktopWorkspacePreference {
  activeTab: WorkspaceTab;
  collapsed: boolean;
}

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

const workspaceTabs = new Set<WorkspaceTab>(['inspector', 'layers', 'elements', 'brand', 'ai']);
const storageSuffix = (orgId?: string | null) => orgId ? `-${orgId}` : '';

export const isMobileDesignerViewport = () =>
  typeof window !== 'undefined' && window.matchMedia('(max-width: 1025px)').matches;

export const readDesktopWorkspacePreference = (
  storage: Pick<Storage, 'getItem'> | undefined,
  orgId?: string | null
): DesktopWorkspacePreference => {
  const suffix = storageSuffix(orgId);
  try {
    const saved = JSON.parse(storage?.getItem(`designer-workspace-panel${suffix}`) || 'null');
    if (workspaceTabs.has(saved?.activeTab) && typeof saved?.collapsed === 'boolean') {
      return saved;
    }
  } catch {
    // Fall through to the legacy floating-panel preferences.
  }

  const legacyOpen = (panel: 'layers' | 'brand') => {
    try {
      return !!JSON.parse(storage?.getItem(`designer-${panel}-panel${suffix}`) || 'null')?.open;
    } catch {
      return false;
    }
  };
  return {
    activeTab: legacyOpen('brand') ? 'brand' : legacyOpen('layers') ? 'layers' : 'inspector',
    collapsed: false,
  };
};

export const writeDesktopWorkspacePreference = (
  storage: PreferenceStorage | undefined,
  orgId: string | null | undefined,
  preference: DesktopWorkspacePreference
) => {
  try {
    storage?.setItem(
      `designer-workspace-panel${storageSuffix(orgId)}`,
      JSON.stringify(preference)
    );
  } catch {
    // Private mode or a full storage quota only disables persistence.
  }
};

type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;

interface DesktopWorkspacePanelProps {
  store: Store;
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  onClose: () => void;
  hasInspectorTarget: boolean;
  currentOutput: number;
  currentOutputSizeKey: string;
  onInsertMedia: InsertDesignerMedia;
  collapsed?: boolean;
}

export const DesktopWorkspacePanel: FC<DesktopWorkspacePanelProps> = ({
  store,
  activeTab,
  onTabChange,
  onClose,
  hasInspectorTarget,
  currentOutput,
  currentOutputSizeKey,
  onInsertMedia,
  collapsed = false,
}) => {
  const t = useT();
  const [activated, setActivated] = useState<ReadonlySet<'elements' | 'brand' | 'ai'>>(() => new Set());
  useEffect(() => {
    if (collapsed || (activeTab !== 'elements' && activeTab !== 'brand' && activeTab !== 'ai')) return;
    const activation = setTimeout(() => {
      setActivated((current) => current.has(activeTab)
        ? current
        : new Set(current).add(activeTab));
    }, 0);
    return () => clearTimeout(activation);
  }, [activeTab, collapsed]);
  const title = {
    inspector: hasInspectorTarget
      ? t('inspector_panel_label', 'Inspector')
      : t('canvas_panel_label', 'Canvas'),
    layers: t('panel_layers', 'Layers'),
    elements: t('elements_label', 'Elements'),
    brand: t('brand_label', 'Brand'),
    ai: t('ai', 'AI'),
  }[activeTab];

  return (
    // Keep w-[320px] in sync with DOCKED_WORKSPACE_WIDTH — the canvas subtracts it.
    <div
      role="region"
      aria-label={title}
      data-workspace-panel={activeTab}
      hidden={collapsed}
      className={`relative w-[320px] shrink-0 self-stretch z-20 flex-col border-s border-studioBorder bg-newBgColorInner shadow-xl ${collapsed ? 'hidden' : 'flex'}`}
    >
      <div className="flex items-center border-b border-studioBorder shrink-0">
        <OverflowTabs
          items={[
            { key: 'inspector', label: t('inspector_panel_label', 'Inspector') },
            { key: 'layers', label: t('panel_layers', 'Layers') },
            { key: 'elements', label: t('elements_label', 'Elements') },
            { key: 'brand', label: t('brand_label', 'Brand') },
            { key: 'ai', label: t('ai', 'AI') },
          ]}
          activeKey={activeTab}
          onSelect={(key) => onTabChange(key as WorkspaceTab)}
          variant="underline"
          containerAware
          semantics="tabs"
          ariaLabel={t('designer_workspace_tabs', 'Workspace panels')}
          listAriaLabel={t('designer_workspace_tabs', 'Workspace panels')}
          className="min-w-0 flex-1 border-b-0 [&_button]:px-[8px] [&_button]:text-[12px]"
        />
        <button
          type="button"
          onClick={onClose}
          aria-label={t('hide_panel', 'Hide panel')}
          data-tooltip-id="tooltip"
          data-tooltip-content={t('hide_panel', 'Hide panel')}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm text-textColor/60 hover:bg-studioBorder/30 hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
        >
          <PanelRightCloseIcon size={18} aria-hidden="true" className="rtl:rotate-180" />
        </button>
      </div>

      {activeTab === 'layers' && (
        <>
          <LayersActions store={store} />
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <LayersPanel store={store} />
          </div>
        </>
      )}
      <div hidden={activeTab === 'layers'} className="min-h-0 flex-1 overflow-y-auto p-3">
        <div hidden={activeTab !== 'inspector'}>
          {hasInspectorTarget ? (
            <InspectorPanel store={store} />
          ) : (
            <CanvasInspector
              key={`canvas-${currentOutput}-${currentOutputSizeKey}`}
              store={store}
            />
          )}
        </div>
        {activated.has('elements') && (
          <div hidden={activeTab !== 'elements'}>
            <ElementsPanel onInsertMedia={onInsertMedia} />
          </div>
        )}
        {activated.has('brand') && (
          <div hidden={activeTab !== 'brand'}>
            <BrandPanel store={store} />
          </div>
        )}
        {activated.has('ai') && (
          <div hidden={activeTab !== 'ai'}>
            <AiPanel store={store} />
          </div>
        )}
      </div>
    </div>
  );
};
