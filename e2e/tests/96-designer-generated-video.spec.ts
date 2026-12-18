import { test, expect, type Page, type Route } from '@playwright/test';
import { PNG } from 'pngjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import Module from 'node:module';
import { buildFramePage } from '../../libraries/nestjs-libraries/src/media/design-render/frame-page';
import { escapeForScriptTag, FRAME_RENDERER_SCRIPT } from '../../libraries/nestjs-libraries/src/media/design-render/frame-renderer-script';
import { interpolateClipWithMotionPath } from '../../libraries/nestjs-libraries/src/media/designer-doc/motion-path';
import type { VideoClip } from '../../libraries/nestjs-libraries/src/media/designer-doc/designer-doc.schema';
import { computeMediaDraw } from '../../libraries/nestjs-libraries/src/media/designer-doc/media-geometry';

const DESIGN_ID = 'design-generated-video-e2e';
const GENERATED_URL = '/mock-storage/generated.mp4';
const REPLACEMENT_URL = '/mock-storage/replacement.webm';
const ASYMMETRIC_URL = '/mock-storage/asymmetric-8x2.png';
const REPLACEMENT_IMAGE_URL = '/mock-storage/replacement-image.png';
const TRANSPARENT_IMAGE_URL = '/mock-storage/transparent.png';
const CUTOUT_SOURCE_URL = '/mock-storage/cutout-source.png';
const CUTOUT_RESULT_URL = '/mock-storage/cutout-result.png';
const CUTOUT_VERTICAL_SOURCE_URL = '/mock-storage/cutout-vertical-source.png';
const CUTOUT_VERTICAL_RESULT_URL = '/mock-storage/cutout-vertical-result.png';
const CUSTOM_POSTER_URL = '/mock-storage/custom-poster.png';
const STOCK_VECTOR_URL = '/mock-storage/outline-vector.svg';
const STOCK_ICON_URL = '/mock-storage/outline-icon.svg';
const STOCK_STICKER_URL = '/mock-storage/animated-sticker.mp4';
const STOCK_PHOTO_URL = ASYMMETRIC_URL;
const STOCK_VIDEO_URL = GENERATED_URL;
const STOCK_VECTOR_THUMB_URL = '/mock-storage/vector-thumb.png';
const IMPORTED_VECTOR_URL = '/mock-storage/imported-vector.png';
const GENERATED_POSTER_URL = 'https://app.postmill.ai/mock-storage/generated-poster.jpg';
const RENDERED_VIDEO_URL = '/mock-storage/designer-render.mp4';
const GENERATE_PATH = '/media/generate-video';

interface CropSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VideoClipSnapshot {
  id: string;
  src?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  naturalWidth?: number;
  naturalHeight?: number;
  startMs: number;
  endMs: number;
  text?: string;
  fileId?: string;
  originId?: string;
  groupId?: string;
  mediaType?: 'video' | 'image';
  fontSize?: number;
  fontWeight?: number;
  fontStyle?: 'normal' | 'italic';
  fontFamily?: string;
  borderRadius?: number | [number, number, number, number];
  filters?: string[];
  smartFilters?: unknown[];
  originalSrc?: string;
  originalFileId?: string;
  maskSrc?: string;
  maskFileId?: string;
  maskEnabled?: boolean;
  keyframes?: unknown[];
  shape?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  crop?: CropSnapshot;
  fitMode?: 'contain' | 'cover' | 'fill';
  blendMode?: string;
  focalPoint?: { x: number; y: number };
  align?: 'left' | 'center' | 'right' | 'justify';
  fillGradient?: {
    type: 'linear' | 'radial';
    angle?: number;
    focalX?: number;
    focalY?: number;
    stops: Array<{ offset: number; color: string }>;
  };
  textStroke?: { color: string; width: number };
  transitionIn?: { type: string; durationMs: number };
  transitionOut?: { type: string; durationMs: number };
  motionPath?: {
    points: Array<{ x: number; y: number; tMs: number }>;
    ease?: 'linear' | 'easeInOut' | 'easeIn' | 'easeOut';
    followRotation?: boolean;
  };
  textReveal?: { mode: 'chars' | 'words'; durationMs?: number };
  rotation?: number;
  volume?: number;
  speed?: number;
  speedCurve?: unknown[];
  fadeInMs?: number;
  fadeOutMs?: number;
}

interface DesignerElementSnapshot extends Omit<VideoClipSnapshot, 'startMs' | 'endMs'> {
  type?: string;
  name?: string;
  parentId?: string;
  productSceneId?: string;
  productSceneProductId?: string;
  richText?: Array<{
    text: string;
    fontFamily?: string;
    fontSize?: number;
    fontWeight?: number;
    fontStyle?: string;
    fill?: string;
  }>;
}

interface DesignerDocSnapshot {
  version: number;
  mode: string;
  outputs: Array<{
    id?: string;
    formatId?: string;
    name?: string;
    width: number;
    height: number;
    durationMs?: number;
    background?: string;
    bg?: {
      type: string;
      src?: string;
      naturalWidth?: number;
      naturalHeight?: number;
      focalPoint?: { x: number; y: number };
    };
    tracks: Array<{
      id: string;
      type: string;
      name?: string;
      clips: VideoClipSnapshot[];
      locked?: boolean;
    }>;
    children?: DesignerElementSnapshot[];
  }>;
}

const blankDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'video',
  outputs: [
    {
      width: 1080,
      height: 1920,
      durationMs: 10_000,
      tracks: [],
    },
  ],
});

const staticElementsDoc = (): DesignerDocSnapshot => ({
  version: 13,
  mode: 'image',
  outputs: [{
    id: 'elements-output',
    formatId: 'elements-static',
    name: 'Elements static',
    width: 400,
    height: 300,
    background: '#ffffff',
    tracks: [],
    children: [{
      id: 'existing-text',
      type: 'text',
      text: 'Keep this image design',
      x: 20,
      y: 20,
      width: 240,
      height: 40,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      fontFamily: 'Inter',
      fontSize: 24,
      fontWeight: 400,
      fill: '#000000',
    }],
  }],
});

const staticCropDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'image',
  outputs: [{
    id: 'static-output',
    formatId: 'static-crop',
    name: 'Static crop',
    width: 400,
    height: 300,
    background: '#000000',
    tracks: [],
    bg: {
      type: 'image',
      src: ASYMMETRIC_URL,
      naturalWidth: 8,
      naturalHeight: 2,
      focalPoint: { x: 0.75, y: 0.5 },
    },
    children: [{
      id: 'static-image',
      type: 'image',
      src: ASYMMETRIC_URL,
      x: 100,
      y: 50,
      width: 200,
      height: 100,
      naturalWidth: 8,
      naturalHeight: 2,
      fitMode: 'cover',
      focalPoint: { x: 0.75, y: 0.5 },
    }],
  }],
});

const richTextDoc = (): DesignerDocSnapshot => ({
  version: 13,
  mode: 'image',
  outputs: [{
    id: 'rich-text-output',
    formatId: 'rich-text',
    name: 'Rich text',
    width: 400,
    height: 300,
    background: '#ffffff',
    tracks: [],
    children: [{
      id: 'rich-text-element',
      type: 'text',
      text: 'Original headline',
      x: 40,
      y: 40,
      width: 300,
      height: 60,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      fontFamily: 'Inter',
      fontSize: 32,
      fontWeight: 400,
      fill: '#000000',
    }],
  }],
});

const videoCropDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'video',
  outputs: [{
    width: 400,
    height: 300,
    durationMs: 4000,
    tracks: [{
      id: 'video-crop-track',
      type: 'video',
      clips: [{
        id: 'video-crop-clip',
        src: GENERATED_URL,
        startMs: 0,
        endMs: 4000,
        x: 50,
        y: 40,
        width: 200,
        height: 100,
        naturalWidth: 720,
        naturalHeight: 1280,
        fitMode: 'cover',
        focalPoint: { x: 0.5, y: 0.75 },
      }],
    }],
  }],
});

const apiPath = (rawUrl: string): string => {
  const pathname = new URL(rawUrl).pathname;
  return pathname.startsWith('/api/') ? pathname.slice(4) : pathname;
};

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

class DesignerMocks {
  readonly generatePosts: string[] = [];
  readonly backgroundRemovalPosts: string[] = [];
  readonly directImagePosts: Array<{ path: string; body: Record<string, unknown> }> = [];
  directImageTools = false;
  readonly maskUploads = new Map<string, Buffer>();
  readonly productSceneUploads = new Map<string, Buffer>();
  readonly maskUploadInternal = new Map<string, string | null>();
  readonly assistantCopyPosts: string[] = [];
  readonly assistantSuggestionPosts: string[] = [];
  readonly unexpectedProviderPosts: string[] = [];
  readonly httpErrors: string[] = [];
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];
  readonly renderRequests: Array<Record<string, unknown>> = [];
  readonly staticRenderRequests: Array<Record<string, unknown>> = [];
  readonly fileInformationUpdates: Array<Record<string, unknown>> = [];
  readonly fontUploads: string[] = [];
  readonly stockSearches: string[] = [];
  stockVectorUploads = 0;
  readonly customFonts: Array<Record<string, unknown>> = [];
  dashboardJobReads = 0;
  studioStatusReads = 0;
  designWrites = 0;
  doc = blankDoc();
  name = 'Generated video E2E';
  brand: {
    id: string;
    name: string;
    palette: string[];
    fontFamilies: string[];
    logoFileIds: string[];
    isDefault: boolean;
  } | null = null;
  jobOutcome: 'completed' | 'failed' = 'completed';
  renderFile = {
    id: 'file-rendered-e2e',
    name: 'designer-render.mp4',
    originalName: 'designer-render.mp4',
    path: RENDERED_VIDEO_URL,
    thumbnail: GENERATED_POSTER_URL,
    alt: '',
    thumbnailTimestamp: 0,
    fileSize: 1000,
    type: 'video',
    tags: null,
    description: null,
    folderId: null,
    createdAt: new Date(0).toISOString(),
    metadata: { generatedPosterUrl: GENERATED_POSTER_URL } as Record<string, unknown>,
  };

  private readonly fixtures = {
    [GENERATED_URL]: {
      file: 'motion-rear-moov.mp4',
      contentType: 'video/mp4',
    },
    [REPLACEMENT_URL]: {
      file: 'replacement.webm',
      contentType: 'video/webm',
    },
    [STOCK_STICKER_URL]: {
      file: 'motion.mp4',
      contentType: 'video/mp4',
    },
    [RENDERED_VIDEO_URL]: {
      file: 'motion-rear-moov.mp4',
      contentType: 'video/mp4',
    },
    [ASYMMETRIC_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    [REPLACEMENT_IMAGE_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    [TRANSPARENT_IMAGE_URL]: {
      file: 'transparent-2x2.png',
      contentType: 'image/png',
    },
    [CUTOUT_SOURCE_URL]: {
      file: 'cutout-source-8x2.png',
      contentType: 'image/png',
    },
    [CUTOUT_RESULT_URL]: {
      file: 'cutout-result-8x2.png',
      contentType: 'image/png',
    },
    [CUTOUT_VERTICAL_SOURCE_URL]: {
      file: 'cutout-vertical-source-8x2.png',
      contentType: 'image/png',
    },
    [CUTOUT_VERTICAL_RESULT_URL]: {
      file: 'cutout-vertical-result-8x2.png',
      contentType: 'image/png',
    },
    [CUSTOM_POSTER_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    '/mock-storage/static-export.png': {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    [GENERATED_POSTER_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    [STOCK_VECTOR_URL]: {
      file: 'outline-vector.svg',
      contentType: 'image/svg+xml',
    },
    [STOCK_ICON_URL]: {
      file: 'outline-vector.svg',
      contentType: 'image/svg+xml',
    },
    [STOCK_VECTOR_THUMB_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    [IMPORTED_VECTOR_URL]: {
      file: 'asymmetric-8x2.png',
      contentType: 'image/png',
    },
    '/mock-fonts/WendyOne-Regular.ttf': {
      file: 'WendyOne-Regular.ttf',
      contentType: 'font/ttf',
    },
    '/mock-fonts/PlaywriteGBJ-VariableFont_wght.ttf': {
      file: 'PlaywriteGBJ-VariableFont_wght.ttf',
      contentType: 'font/ttf',
    },
  };

  async install(page: Page) {
    page.on('response', (response) => {
      if (response.status() >= 400 && !/gravatar\.com|ingest\.us\.sentry\.io|\.(?:otf|ttf|woff2?)(?:$|\?)/.test(response.url())) {
        this.httpErrors.push(`${response.status()} ${response.request().method()} ${response.url()}`);
      }
    });
    page.on('pageerror', (error) => this.pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (/Download the React DevTools|\[Fast Refresh\]|ResizeObserver loop|Sentry Logger|Loading the font|Failed to load resource: the server responded with a status of 404/i.test(text)) return;
      this.consoleErrors.push(text);
    });

    await page.route('**/*', async (route) => {
      const request = route.request();
      const method = request.method();
      const rawPathname = new URL(request.url()).pathname;
      const pathname = apiPath(request.url());
      const hostname = new URL(request.url()).hostname;
      if (hostname === 'www.gravatar.com') {
        await route.fulfill({ status: 204 });
        return;
      }
      if (hostname.endsWith('.ingest.us.sentry.io')) {
        await json(route, {});
        return;
      }
      if (method === 'GET' && pathname === '/user/self') {
        await json(route, {
          id: 'e2e-user',
          email: 'qa@example.test',
          orgId: 'e2e-org',
          role: 'owner',
          tier: 'TEAM',
          isSuperAdmin: true,
          activated: true,
          setupCompleted: true,
          profile: {},
        });
        return;
      }
      if (method === 'POST' && pathname === '/user/preferred-language') {
        await json(route, {});
        return;
      }
      if (method === 'GET' && pathname === '/settings/roles/me') {
        await json(route, { role: 'owner', permissions: [], isSuperAdmin: true });
        return;
      }
      // The narrow-window bottom bar (visible in the mobile projects) requests its
      // Inbox badge; this harness runs with no backend behind the mocked routes.
      if (method === 'GET' && pathname === '/posts/inbox/unread-count') {
        await json(route, { unreadCount: 0 });
        return;
      }
      if (method === 'GET' && pathname === '/user/organizations') {
        await json(route, [{ id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] }]);
        return;
      }
      if (method === 'GET' && pathname === '/brands') {
        // The Designer brand context only treats enabled brands as selectable;
        // the fixtures predate that flag.
        await json(route, this.brand ? [{ ...this.brand, enabled: true }] : []);
        return;
      }
      if (method === 'GET' && ['/announcements', '/notifications', '/integrations/list'].includes(pathname)) {
        await json(route, []);
        return;
      }
      if (method === 'GET' && ['/settings/media/config', '/settings/ai/config', '/settings/storage', '/files/limits'].includes(pathname)) {
        await json(route, {});
        return;
      }

      if (method === 'GET' && pathname.startsWith('/mock-masks/')) {
        const body = this.maskUploads.get(pathname);
        if (body) {
          await route.fulfill({ status: 200, contentType: 'image/png', body });
          return;
        }
      }

      if (method === 'GET' && pathname.startsWith('/mock-product-scenes/')) {
        const body = this.productSceneUploads.get(pathname);
        if (body) {
          await route.fulfill({ status: 200, contentType: 'image/png', body });
          return;
        }
      }

      const optimizerSource = pathname === '/_next/image'
        ? new URL(request.url()).searchParams.get('url')
        : null;
      const fixturePath = new URL(optimizerSource || pathname, 'https://app.postmill.ai').pathname;
      const fixture = Object.entries(this.fixtures).find(([source]) =>
        new URL(source, 'https://app.postmill.ai').pathname === fixturePath
      )?.[1];
      if (fixture && method === 'GET') {
        await fulfillVideo(route, fixture.file, fixture.contentType);
        return;
      }

      if (pathname === '/media/tools/status' && method === 'GET') {
        await json(route, {
          operations: {
            tts: { available: true },
            stt: { available: true },
            'bg-remove': { available: true },
            ...(this.directImageTools ? {
              upscale: { available: true },
              image: { available: true },
              inpaint: { available: true },
              outpaint: { available: true },
            } : {}),
          },
          tools: Object.fromEntries(
            [
              'text-to-video',
              'image-to-video',
              'video-upscale',
              'video-background',
              'video-to-video',
              'text-to-music',
              'video-avatar',
              'image-slide',
            ].map((tool) => [tool, { available: true }])
          ),
        });
        return;
      }

      if (pathname === '/dashboard/media-jobs' && method === 'GET') {
        this.dashboardJobReads++;
        await json(route, { jobs: [] });
        return;
      }

      if (pathname === '/media/generation-providers' && method === 'GET') {
        await json(route, {
          providers: [{ identifier: 'replicate', name: 'Replicate' }],
          default: { providerId: 'mock-provider', model: 'mock-video' },
        });
        return;
      }

      if (['/media/studio/replicate/status', '/media/replicate/status'].includes(pathname) && method === 'GET') {
        this.studioStatusReads++;
        await json(route, { configured: true, enabled: true });
        return;
      }

      if (pathname === '/media/replicate/categories' && method === 'GET') {
        await json(route, [
          { key: 'text-to-video', medium: 'video', label: 'Text to Video', execution: 'async' },
          { key: 'image-to-video', medium: 'video', label: 'Image to Video', execution: 'async' },
        ]);
        return;
      }

      if (/^\/media\/replicate\/categories\/(text|image)-to-video\/models$/.test(pathname) && method === 'GET') {
        await json(route, []);
        return;
      }

      if (pathname === '/media/studio/replicate/jobs' && method === 'GET') {
        await json(route, []);
        return;
      }

      if (pathname === '/files/folders' && method === 'GET') {
        await json(route, []);
        return;
      }

      if (pathname === '/files/by-ids' && method === 'GET') {
        // Brand Kits now resolve their referenced logo/intro/outro files
        // through this endpoint; without a mock the request escapes to the real
        // backend and fails CORS in the production-build harness.
        const ids = (new URL(route.request().url()).searchParams.get('ids') || '').split(',');
        await json(route, {
          results: ids.includes('replacement-image-file') ? [{
            id: 'replacement-image-file',
            name: 'replacement-image.png',
            originalName: 'replacement-image.png',
            path: REPLACEMENT_IMAGE_URL,
            thumbnail: REPLACEMENT_IMAGE_URL,
            alt: null,
            thumbnailTimestamp: null,
            fileSize: 1234,
            type: 'image',
            tags: null,
            description: null,
            folderId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            metadata: { dimensions: { width: 8, height: 2 }, mimeType: 'image/png' },
          }] : [],
        });
        return;
      }
      if (pathname === '/files' && method === 'GET' && request.resourceType() !== 'document') {
        await json(route, {
          results: [
            this.renderFile,
            {
              id: 'replacement-image-file',
              name: 'replacement-image.png',
              originalName: 'replacement-image.png',
              path: REPLACEMENT_IMAGE_URL,
              thumbnail: REPLACEMENT_IMAGE_URL,
              alt: null,
              thumbnailTimestamp: null,
              fileSize: 1234,
              type: 'image',
              tags: null,
              description: null,
              folderId: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              metadata: { dimensions: { width: 8, height: 2 }, mimeType: 'image/png' },
            },
          ],
          total: 2,
        });
        return;
      }

      if (pathname === '/media/designer-assistant/copy' && method === 'POST') {
        this.assistantCopyPosts.push(request.postData() || '');
        await json(route, { variants: ['AI holiday headline', 'Second option', 'Third option'] });
        return;
      }

      if (pathname === '/media/designer-assistant/suggestions' && method === 'POST') {
        this.assistantSuggestionPosts.push(request.postData() || '');
        await json(route, {
          suggestions: [{
            category: 'font',
            title: 'Use a serif headline',
            rationale: 'Improve seasonal contrast',
            style: { fontFamily: 'Georgia', fill: '#123456' },
          }],
        });
        return;
      }

      if (pathname === '/media/remove-background' && method === 'POST') {
        const body = request.postDataJSON() as { imageUrl?: string };
        this.backgroundRemovalPosts.push(request.postData() || '');
        await new Promise((resolve) => setTimeout(resolve, 250));
        await json(route, {
          url: body.imageUrl === CUTOUT_VERTICAL_SOURCE_URL
            ? CUTOUT_VERTICAL_RESULT_URL
            : [CUTOUT_SOURCE_URL, ASYMMETRIC_URL, REPLACEMENT_IMAGE_URL].includes(body.imageUrl || '')
              ? CUTOUT_RESULT_URL
              : TRANSPARENT_IMAGE_URL,
        });
        return;
      }

      if (pathname === '/media/outpaint/cleanup' && method === 'POST') {
        await json(route, { success: true });
        return;
      }

      if (['/media/upscale', '/media/inpaint', '/media/image-to-image'].includes(pathname) && method === 'POST') {
        this.directImagePosts.push({ path: pathname, body: request.postDataJSON() as Record<string, unknown> });
        await json(route, { url: REPLACEMENT_IMAGE_URL });
        return;
      }

      if (pathname === GENERATE_PATH && method === 'POST') {
        this.generatePosts.push(request.postData() || '');
        await json(route, { id: this.jobOutcome === 'completed' ? 'job-complete' : 'job-failed' });
        return;
      }

      if (pathname === '/media/jobs/job-complete' && method === 'GET') {
        await json(route, {
          status: 'completed',
          artifactUrl: GENERATED_URL,
          fileId: 'file-generated-e2e',
          fileType: 'video',
          metadata: {
            dimensions: { width: 720, height: 1280 },
            durationMs: 4000,
          },
        });
        return;
      }

      if (pathname === '/media/jobs/job-failed' && method === 'GET') {
        await json(route, { status: 'failed', error: 'Mock generation failed' });
        return;
      }

      if (pathname === '/media/detect-focal-point' && method === 'POST') {
        await json(route, { x: 0.5, y: 0.5 });
        return;
      }

      if (pathname === '/media/upscale-video' && method === 'POST') {
        await json(route, { id: REPLACEMENT_URL });
        return;
      }

      if (pathname === '/media/stock/photos' && method === 'GET') {
        this.stockSearches.push(`${pathname}?${new URL(request.url()).searchParams}`);
        await json(route, {
          results: [{
            id: 'photo-1',
            url: STOCK_PHOTO_URL,
            thumbUrl: STOCK_PHOTO_URL,
            description: 'QA stock photo',
            author: 'QA Photos',
            authorUrl: 'https://example.com/photos',
            sourceUrl: 'https://example.com/photo',
            width: 1600,
            height: 400,
            source: 'unsplash',
            downloadLocation: null,
            attribution: { provider: 'Unsplash' },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'unsplash',
        });
        return;
      }

      if (pathname === '/media/stock/videos' && method === 'GET') {
        this.stockSearches.push(`${pathname}?${new URL(request.url()).searchParams}`);
        await json(route, {
          results: [{
            id: 'video-1',
            url: STOCK_VIDEO_URL,
            thumbUrl: ASYMMETRIC_URL,
            description: 'QA stock video',
            author: 'QA Videos',
            authorUrl: 'https://example.com/videos',
            sourceUrl: 'https://example.com/video',
            width: 720,
            height: 1280,
            duration: 4,
            source: 'pexels',
            attribution: { provider: 'Pexels' },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'pexels',
        });
        return;
      }

      if (pathname === '/media/stock/audio' && method === 'GET') {
        await json(route, {
          results: [{
            id: 'audio-1',
            url: GENERATED_URL,
            downloadUrl: GENERATED_URL,
            name: 'QA stock audio',
            duration: 4,
            author: 'QA Audio',
            source: 'jamendo',
            attribution: { provider: 'Jamendo' },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'jamendo',
        });
        return;
      }

      if (pathname === '/media/stock/stickers' && method === 'GET') {
        await json(route, {
          results: [{
            id: 'animated-sticker-1',
            url: ASYMMETRIC_URL,
            thumbUrl: ASYMMETRIC_URL,
            mp4Url: STOCK_STICKER_URL,
            isSticker: true,
            description: 'QA animated sticker',
            author: 'QA Stickers',
            authorUrl: 'https://example.com/stickers',
            sourceUrl: 'https://example.com/sticker',
            width: 720,
            height: 1280,
            source: 'giphy',
            attribution: { provider: 'GIPHY' },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'giphy',
        });
        return;
      }

      if (pathname === '/media/stock/icons' && method === 'GET') {
        await json(route, {
          results: [{
            id: 'mdi:square',
            url: STOCK_ICON_URL,
            thumbUrl: STOCK_ICON_URL,
            description: 'QA outline icon',
            author: 'QA Icons',
            authorUrl: 'https://example.com/icons',
            sourceUrl: 'https://example.com/icon',
            width: 24,
            height: 24,
            source: 'iconify',
            prefix: 'mdi',
            iconName: 'square',
            license: 'MIT',
            attribution: { provider: 'Iconify', license: 'MIT' },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'iconify',
        });
        return;
      }

      if (pathname === '/media/icons/resolve' && method === 'GET') {
        await json(route, { body: '<rect x="3" y="3" width="18" height="18" fill="none" stroke="currentColor" stroke-width="4"/>' });
        return;
      }

      if (pathname === '/media/stock/vectors' && method === 'GET') {
        await json(route, {
          results: [{
            id: 'vector-1',
            url: STOCK_VECTOR_URL,
            thumbUrl: STOCK_VECTOR_THUMB_URL,
            description: 'QA outline vector',
            author: 'QA Artist',
            authorUrl: 'https://example.com/qa-artist',
            sourceUrl: 'https://example.com/vector',
            width: 24,
            height: 24,
            source: 'pixabay',
            attribution: { provider: 'Pixabay', userId: 42 },
          }],
          page: 1,
          totalPages: 1,
          configured: true,
          source: 'pixabay',
        });
        return;
      }

      if (pathname === '/media/fonts' && method === 'GET') {
        await json(route, this.customFonts);
        return;
      }

      if (pathname === '/media/fonts/upload' && method === 'POST') {
        const multipart = request.postDataBuffer()?.toString('latin1') || '';
        const fileName = /filename="([^"]+)"/.exec(multipart)?.[1] || 'unknown.ttf';
        this.fontUploads.push(fileName);
        const family = fileName.startsWith('WendyOne') ? 'Wendy One' : 'Playwrite GB J';
        const entry = {
          family,
          fileId: `font-${this.customFonts.length + 1}`,
          path: `/mock-fonts/${fileName}`,
          weights: [400],
          serverRender: true,
        };
        this.customFonts.push(entry);
        await json(route, { uploaded: entry });
        return;
      }

      if (pathname === '/media/designs/render' && method === 'POST') {
        const body = request.postDataJSON();
        this.staticRenderRequests.push(body);
        const png = await renderStaticExportMock(body);
        await route.fulfill({ status: 200, contentType: 'image/png', body: png });
        return;
      }

      if (pathname === '/media/designs/render-video' && method === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        this.renderRequests.push(body);
        this.renderFile.thumbnail = typeof body.posterUrl === 'string'
          ? body.posterUrl
          : GENERATED_POSTER_URL;
        this.renderFile.thumbnailTimestamp = typeof body.posterTimeMs === 'number'
          ? body.posterTimeMs
          : 0;
        await json(route, { id: 'designer-render-job', status: 'pending' });
        return;
      }

      if (pathname === '/media/designs/render-video/designer-render-job' && method === 'GET') {
        await json(route, {
          id: 'designer-render-job',
          status: 'completed',
          progress: 100,
          artifactUrl: RENDERED_VIDEO_URL,
          fileId: this.renderFile.id,
          alt: this.renderFile.alt,
          thumbnailUrl: this.renderFile.thumbnail,
          generatedPosterUrl: this.renderFile.metadata.generatedPosterUrl,
          thumbnailTimestamp: this.renderFile.thumbnailTimestamp,
        });
        return;
      }

      if (pathname === '/files/information' && method === 'POST') {
        const body = request.postDataJSON() as Record<string, unknown>;
        this.fileInformationUpdates.push(body);
        this.renderFile.thumbnail = String(body.thumbnail);
        this.renderFile.thumbnailTimestamp = Number(body.thumbnailTimestamp || 0);
        this.renderFile.alt = String(body.alt || '');
        await json(route, this.renderFile);
        return;
      }

      if (pathname === '/files' && method === 'GET' && request.resourceType() !== 'document') {
        await json(route, { results: [this.renderFile], total: 1 });
        return;
      }

      if (method === 'POST' && /^\/files\/[^/]+\/usage$/.test(pathname)) {
        await json(route, { success: true, recorded: true });
        return;
      }

      if (pathname === '/files/folders' && method === 'GET') {
        await json(route, []);
        return;
      }

      if (pathname === '/files/upload-simple' && method === 'POST') {
        const multipart = request.postDataBuffer()?.toString('latin1') || '';
        if (multipart.includes('QA outline vector.png')) {
          this.stockVectorUploads++;
          await json(route, { id: 'vector-file-1', path: IMPORTED_VECTOR_URL });
          return;
        }
        if (multipart.includes(':product-scene:')) {
          const raw = request.postDataBuffer()!;
          const start = raw.indexOf(Buffer.from('\r\n\r\n')) + 4;
          const end = raw.indexOf(Buffer.from('\r\n--'), start);
          const fileId = `product-scene-file-${this.productSceneUploads.size + 1}`;
          const path = `/mock-product-scenes/${fileId}.png`;
          this.productSceneUploads.set(path, raw.subarray(start, end));
          await json(route, { id: fileId, path });
          return;
        }
        if (multipart.includes(':mask')) {
          const raw = request.postDataBuffer()!;
          const start = raw.indexOf(Buffer.from('\r\n\r\n')) + 4;
          const end = raw.lastIndexOf(Buffer.from('\r\n--'));
          const fileId = `mask-file-${this.maskUploads.size + 1}`;
          const path = `/mock-masks/${fileId}.png`;
          const internal = multipart.match(/name="internal"\r\n\r\n([^\r]+)/)?.[1] || null;
          this.maskUploadInternal.set(path, internal);
          this.maskUploads.set(path, raw.subarray(start, end));
          if (internal !== 'design-asset') {
            await json(route, { message: 'Designer working masks must be internal' }, 400);
            return;
          }
          await json(route, { id: fileId, path });
          return;
        }
        const customPoster = multipart.includes('asymmetric-8x2.png');
        await json(route, customPoster
          ? { id: 'custom-poster-e2e', path: CUSTOM_POSTER_URL }
          : { id: 'static-export-png', path: '/mock-storage/static-export.png' });
        return;
      }

      if (pathname === `/media/designs/${DESIGN_ID}` && method === 'GET') {
        await json(route, { id: DESIGN_ID, name: this.name, doc: this.doc });
        return;
      }

      if (pathname === `/media/designs/${DESIGN_ID}` && method === 'PUT') {
        const body = request.postDataJSON() as { name: string; doc: DesignerDocSnapshot };
        this.name = body.name;
        this.doc = body.doc;
        this.designWrites++;
        await json(route, { id: DESIGN_ID, name: this.name, doc: this.doc });
        return;
      }

      if (method === 'POST' && /^\/media\/(studio\/[^/]+\/generate|generate-)/.test(pathname)) {
        this.unexpectedProviderPosts.push(`${method} ${pathname}`);
        await json(route, { message: 'Unexpected provider call blocked by E2E' }, 503);
        return;
      }

      const frontendOrigin = process.env.E2E_FRONTEND_ORIGIN;
      const requestUrl = new URL(request.url());
      if (
        frontendOrigin &&
        requestUrl.origin === 'https://app.postmill.ai' &&
        !rawPathname.startsWith('/api/')
      ) {
        const frontend = new URL(frontendOrigin);
        if (frontend.protocol !== 'http:' || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(frontend.hostname)) {
          throw new Error('E2E_FRONTEND_ORIGIN must be a loopback HTTP origin');
        }
        const headers = { ...request.headers() };
        delete headers.host;
        delete headers['content-length'];
        const response = await fetch(`${frontendOrigin}${pathname}${requestUrl.search}`, {
          method,
          headers,
          body: request.postDataBuffer() ?? undefined,
        });
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) {
            responseHeaders[key] = value;
          }
        });
        await route.fulfill({
          status: response.status,
          headers: responseHeaders,
          body: Buffer.from(await response.arrayBuffer()),
        });
        return;
      }

      const backendOrigin = process.env.E2E_BACKEND_ORIGIN;
      const backend = backendOrigin ? new URL(backendOrigin) : null;
      if (backend && (requestUrl.origin === 'https://api.postmill.ai' || requestUrl.origin === backend.origin)) {
        if (backend.protocol !== 'http:' || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(backend.hostname)) {
          throw new Error('E2E_BACKEND_ORIGIN must be a loopback HTTP origin');
        }
        const headers = { ...request.headers() };
        delete headers.host;
        delete headers['content-length'];
        const localCookies = await page.context().cookies(page.url());
        headers.cookie = localCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
        const response = await fetch(`${backendOrigin}${pathname}${new URL(request.url()).search}`, {
          method,
          headers,
          body: request.postDataBuffer() ?? undefined,
        });
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) {
            responseHeaders[key] = value;
          }
        });
        if (headers.origin) responseHeaders['access-control-allow-origin'] = headers.origin;
        responseHeaders['access-control-allow-credentials'] = 'true';
        await route.fulfill({
          status: response.status,
          headers: responseHeaders,
          body: Buffer.from(await response.arrayBuffer()),
        });
        return;
      }

      await route.continue();
    });
  }

  savedClips(): VideoClipSnapshot[] {
    return this.doc.outputs[0].tracks?.flatMap((track) => track.clips) ?? [];
  }

  expectClean() {
    expect(this.unexpectedProviderPosts, 'no unmocked provider generation POSTs').toEqual([]);
    expect(this.httpErrors, 'no HTTP route errors').toEqual([]);
    expect(this.consoleErrors, 'no browser console errors').toEqual([]);
    expect(this.pageErrors, 'no uncaught browser errors').toEqual([]);
  }
}

async function fulfillVideo(route: Route, fixtureFile: string, contentType: string) {
  const fixtureDir = fixtureFile.endsWith('.ttf')
    ? path.join(__dirname, '../../apps/frontend/public/fonts')
    : path.join(__dirname, '../fixtures');
  const body = fs.readFileSync(path.join(fixtureDir, fixtureFile));
  const range = route.request().headers()['range'];
  const common = {
    'accept-ranges': 'bytes',
    'content-type': contentType,
    'cache-control': 'no-store',
  };
  if (!range) {
    await route.fulfill({ status: 200, headers: common, body });
    return;
  }

  const match = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!match) {
    await route.fulfill({ status: 416, headers: { 'content-range': `bytes */${body.length}` } });
    return;
  }
  const start = Number(match[1]);
  const end = Math.min(match[2] ? Number(match[2]) : body.length - 1, body.length - 1);
  if (start >= body.length || end < start) {
    await route.fulfill({ status: 416, headers: { 'content-range': `bytes */${body.length}` } });
    return;
  }
  await route.fulfill({
    status: 206,
    headers: { ...common, 'content-range': `bytes ${start}-${end}/${body.length}` },
    body: body.subarray(start, end + 1),
  });
}

async function openDesigner(page: Page, mocks: DesignerMocks) {
  await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'AI Video', exact: true })).toBeEnabled({ timeout: 60_000 });
  await expect.poll(() => mocks.dashboardJobReads).toBeGreaterThan(0);
}

async function openGenerationDialog(page: Page) {
  await page.getByRole('button', { name: 'AI Video', exact: true }).click();
  await expect(page.getByPlaceholder('Describe the video you want to generate...')).toBeVisible();
}

async function generateFromDefaultProvider(page: Page, prompt: string) {
  await openGenerationDialog(page);
  await page.getByPlaceholder('Describe the video you want to generate...').fill(prompt);
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
}

async function saveDesign(page: Page) {
  // The top-bar Save button collapses below 1400 px (KAN-40), but the shortcut
  // is a supported path at every width, so use it instead of a viewport-
  // dependent locator.
  await page.keyboard.press('Control+s');
  await expect(page.getByRole('status', { name: 'Design save status' })).toContainText('Saved');
}

async function canvasFingerprint(page: Page): Promise<string> {
  return page.locator('.konvajs-content canvas').evaluateAll((canvases) => {
    let hash = 2166136261;
    let samples = 0;
    for (const canvas of canvases) {
      const context = canvas.getContext('2d');
      if (!context || !canvas.width || !canvas.height) continue;
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const stride = Math.max(4, Math.floor(pixels.length / 12000 / 4) * 4);
      for (let index = 0; index < pixels.length; index += stride) {
        hash ^= pixels[index] + pixels[index + 1] * 3 + pixels[index + 2] * 7 + pixels[index + 3] * 11;
        hash = Math.imul(hash, 16777619);
        samples++;
      }
    }
    return `${samples}:${hash >>> 0}`;
  });
}

async function canvasCenterRgb(page: Page): Promise<number> {
  return page.locator('.konvajs-content canvas').first().evaluate((canvas) => {
    const context = canvas.getContext('2d');
    if (!context || !canvas.width || !canvas.height) return 0;
    const pixel = context.getImageData(
      Math.floor(canvas.width / 2),
      Math.floor(canvas.height / 2),
      1,
      1
    ).data;
    return pixel[0] + pixel[1] + pixel[2];
  });
}

async function expectRealPlayback(page: Page) {
  const video = page.locator('video').first();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => canvasCenterRgb(page), 'the decoded frame must be visible, not a black artboard').toBeGreaterThan(0);
  const beforeTime = await video.evaluate((element: HTMLVideoElement) => element.currentTime);
  const beforePixels = await canvasFingerprint(page);

  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(beforeTime + 0.25);
  await expect.poll(() => canvasCenterRgb(page), 'playback must keep painting real frames').toBeGreaterThan(0);
  await expect.poll(() => canvasFingerprint(page)).not.toBe(beforePixels);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
}

test.describe('Designer generated video (fully mocked provider and storage)', () => {
  test('explicit generation lands, scales, plays, saves/reopens, and replaces the same clip source', async ({ page }) => {
    const mocks = new DesignerMocks();
    await mocks.install(page);
    await openDesigner(page, mocks);
    expect(mocks.generatePosts, 'mount must not generate').toHaveLength(0);

    await openGenerationDialog(page);
    await page.getByLabel('Provider:').selectOption('replicate');
    await page.getByLabel('Category').selectOption({ label: 'Text to Video' });
    await page.getByLabel('Provider:').selectOption('');
    await expect(page.getByRole('button', { name: 'Generate', exact: true })).toBeVisible();
    expect(mocks.generatePosts, 'provider/category switch must not generate').toHaveLength(0);
    await page.getByPlaceholder('Describe the video you want to generate...').fill('A deterministic moving fixture');
    await page.getByRole('button', { name: 'Generate', exact: true }).click();

    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);
    await expect(page.locator('video')).toHaveCount(1);
    await expect.poll(() => mocks.savedClips().length, 'autosave persists the generated clip').toBe(1);
    expect(mocks.generatePosts, 'exactly one explicit Generate POST').toHaveLength(1);
    expect(JSON.parse(mocks.generatePosts[0]).prompt).toBe('A deterministic moving fixture');

    const inserted = mocks.savedClips()[0];
    expect(inserted).toMatchObject({
      src: GENERATED_URL,
      x: 0,
      y: 0,
      width: 1080,
      height: 1920,
      naturalWidth: 720,
      naturalHeight: 1280,
      startMs: 0,
      endMs: 4000,
    });
    expect(inserted.width! / inserted.height!).toBeCloseTo(720 / 1280, 8);
    await expectRealPlayback(page);

    await saveDesign(page);
    const savedId = mocks.savedClips()[0].id;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);
    await expect(page.locator('video')).toHaveCount(1);
    await expect.poll(() => mocks.dashboardJobReads).toBeGreaterThan(1);
    expect(mocks.generatePosts, 'reload must not generate again').toHaveLength(1);
    await expectRealPlayback(page);

    await page.getByRole('slider', { name: 'Seek timeline', exact: true }).press('Home');
    await expect(page.getByRole('slider', { name: 'Seek timeline', exact: true })).toHaveAttribute('aria-valuenow', '0');
    const beforeReplacementPixels = await canvasFingerprint(page);
    await page.getByRole('slider', { name: 'Clip', exact: true }).click({ button: 'right' });
    await page.getByRole('button', { name: 'Upscale', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Upscale video', exact: true }).press('Enter');
    await expect(page.locator('video')).toHaveAttribute('src', REPLACEMENT_URL);
    await expect.poll(() => page.locator('video').evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
    await expect.poll(() => canvasFingerprint(page)).not.toBe(beforeReplacementPixels);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);

    await saveDesign(page);
    await expect.poll(() => mocks.savedClips()[0]?.src).toBe(REPLACEMENT_URL);
    expect(mocks.savedClips()).toHaveLength(1);
    expect(mocks.savedClips()[0].id, 'source replacement preserves clip id').toBe(savedId);
    expect(mocks.generatePosts, 'transform must not re-run text-to-video generation').toHaveLength(1);
    mocks.expectClean();
  });

  test('a terminal failed job creates no clip and no duplicate generation POST', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.jobOutcome = 'failed';
    await mocks.install(page);
    await openDesigner(page, mocks);

    await generateFromDefaultProvider(page, 'This job is mocked to fail');
    await expect(page.getByText('Mock generation failed', { exact: true })).toBeVisible();
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(0);
    await expect(page.locator('video')).toHaveCount(0);
    expect(mocks.savedClips()).toHaveLength(0);
    expect(mocks.generatePosts).toHaveLength(1);

    await openGenerationDialog(page);
    await page.getByLabel('Provider:').selectOption('replicate');
    await page.getByLabel('Category').selectOption({ label: 'Text to Video' });
    expect(mocks.generatePosts, 'reopening or switching provider must not retry').toHaveLength(1);
    expect(mocks.savedClips()).toHaveLength(0);
    mocks.expectClean();
  });
});


const essentialsDoc = (): DesignerDocSnapshot => ({
  version: 10,
  mode: 'video',
  outputs: [{
    id: 'essentials-output',
    formatId: 'essentials',
    name: 'Essentials',
    width: 400,
    height: 300,
    durationMs: 6000,
    tracks: [
      {
        id: 'image-track', type: 'image',
        clips: [{
          id: 'image-original', originId: 'shared-image', src: ASYMMETRIC_URL,
          fileId: 'old-image-file', originalSrc: ASYMMETRIC_URL,
          originalFileId: 'old-image-file', smartFilters: [{ id: 'blur', enabled: true }],
          filters: ['sepia:0.2'], crop: { x: 0, y: 0, width: 2, height: 2 },
          startMs: 0, endMs: 4000, x: 20, y: 20, width: 120, height: 60,
          naturalWidth: 8, naturalHeight: 2, keyframes: [],
        }],
      },
      {
        id: 'shape-track', type: 'shape',
        clips: [{
          id: 'shape-original', shape: 'rect', startMs: 0, endMs: 6000,
          x: 200, y: 20, width: 100, height: 100, fill: '#ff0000',
        }],
      },
      {
        id: 'text-track', type: 'text',
        clips: [{
          id: 'text-original', text: 'Style me', startMs: 0, endMs: 6000,
          x: 20, y: 180, width: 250, height: 50, fontSize: 32,
          fontWeight: 400, fontStyle: 'normal', fill: '#ffffff',
        }],
      },
    ],
  }],
});

const manyTracksDoc = (): DesignerDocSnapshot => {
  const doc = essentialsDoc();
  const tracks = doc.outputs[0].tracks;
  tracks[0].name = 'Image main';
  tracks[1].name = 'Shape main';
  tracks[2].name = 'Text main';
  tracks[2].clips = [
    { ...tracks[2].clips[0], id: 'text-original', endMs: 3000 },
    { ...tracks[2].clips[0], id: 'text-next', startMs: 3000, endMs: 6000 },
  ];
  for (let index = 1; index <= 3; index++) {
    tracks.push({
      id: `extra-track-${index}`,
      type: 'text',
      name: `Extra ${index}`,
      clips: [{
        id: `extra-clip-${index}`,
        text: `Extra ${index}`,
        startMs: 0,
        endMs: 6000,
        x: 20,
        y: 180,
        width: 250,
        height: 50,
        fontSize: 32,
      }],
    });
  }
  return doc;
};
const arrangementDoc = (): DesignerDocSnapshot => ({
  version: 14,
  mode: 'video',
  outputs: [{
    id: 'arrangement-output',
    formatId: 'arrangement',
    name: 'Clip arrangement',
    width: 400,
    height: 300,
    durationMs: 6000,
    tracks: [
      {
        id: 'shared-track', type: 'shape',
        clips: [
          {
            id: 'arrange-red', originId: 'arrange-red-origin', groupId: 'arrange-red-group',
            shape: 'rect', startMs: 0, endMs: 4000,
            x: 0, y: 0, width: 200, height: 200, fill: '#ff0000',
            keyframes: [
              { tMs: 0, props: { x: 0, y: 0, width: 200, height: 200 } },
              { tMs: 4000, props: { x: 0, y: 0, width: 200, height: 200 } },
            ],
          },
          {
            id: 'shared-resident', shape: 'rect', startMs: 4000, endMs: 6000,
            x: 0, y: 0, width: 200, height: 200, fill: '#00ff00',
          },
        ],
      },
      {
        id: 'target-track', type: 'shape',
        clips: [{
          id: 'arrange-blue', shape: 'rect', startMs: 0, endMs: 4000,
          x: 0, y: 0, width: 200, height: 200, fill: '#0000ff',
        }],
      },
    ],
  }],
});

const motionDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'video',
  outputs: [{
    width: 1080,
    height: 1920,
    durationMs: 12_000,
    tracks: [
      {
        id: 'video-a',
        type: 'video',
        clips: [{
          id: 'clip-a',
          src: GENERATED_URL,
          startMs: 0,
          endMs: 2000,
          x: 0,
          y: 0,
          width: 1080,
          height: 1920,
          naturalWidth: 720,
          naturalHeight: 1280,
        }],
      },
      { id: 'video-b', type: 'video', clips: [] },
      {
        id: 'shape-a',
        type: 'shape',
        clips: [{
          id: 'shape-1',
          shape: 'rect',
          startMs: 0,
          endMs: 8000,
          x: 40,
          y: 40,
          width: 220,
          height: 120,
          fill: '#ff0000',
        }],
      },
      {
        id: 'text-a',
        type: 'text',
        clips: [{
          id: 'text-1',
          text: 'Resize me',
          startMs: 0,
          endMs: 8000,
          x: 60,
          y: 300,
          width: 220,
          height: 50,
          fontSize: 32,
          align: 'left',
          fill: '#ffffff',
        }],
      },
    ],
  }],
});

const timelineTrackRow = (page: Page, label: string) =>
  page
    .getByTitle(label, { exact: true })
    .first()
    .locator('xpath=ancestor::div[contains(@class,"items-stretch")][1]');

const clipOnTrack = (page: Page, label: string) =>
  timelineTrackRow(page, label.toLowerCase())
    .getByRole('slider', { name: 'Clip', exact: true });

test.describe('Designer motion graphics editing (mocked local document)', () => {
  test('track drops, keyboard moves, canvas resize/style/duplicate, and reload persistence', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(3);

    await clipOnTrack(page, 'Video 1').first().click();
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips.length).toBe(2);
    const duplicateId = mocks.doc.outputs[0].tracks[0].clips[1].id;
    expect(duplicateId).not.toBe('clip-a');

    let source = await clipOnTrack(page, 'Video 1').nth(1).boundingBox();
    const target = await page.getByTitle('video 2', { exact: true }).boundingBox();
    expect(source).not.toBeNull();
    expect(target).not.toBeNull();
    await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2);
    await page.mouse.down();
    await page.mouse.move(target!.x + target!.width / 2, target!.y + target!.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => mocks.doc.outputs[0].tracks[1].clips[0]?.id).toBe(duplicateId);
    expect(mocks.doc.outputs[0].tracks.filter((track) => track.type === 'video')).toHaveLength(2);

    source = await clipOnTrack(page, 'Video 2').first().boundingBox();
    const lastTrack = await timelineTrackRow(page, 'text').boundingBox();
    expect(source).not.toBeNull();
    expect(lastTrack).not.toBeNull();
    // The new-track zone is the single row slot immediately below the last
    // track. Measure the whole row (not its title label) and drop just past
    // its bottom so the pointer maps to trackCount rather than another track.
    const newTrackY = lastTrack!.y + lastTrack!.height + 8;
    await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2);
    await page.mouse.down();
    await page.mouse.move(source!.x + source!.width / 2, newTrackY, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => mocks.doc.outputs[0].tracks.filter((track) => track.type === 'video').length).toBe(3);

    const moved = clipOnTrack(page, 'Video 3').first();
    await moved.focus();
    await moved.press('ArrowRight');
    await expect.poll(() => {
      const clip = mocks.savedClips().find((item) => item.id === duplicateId);
      return clip ? [clip.startMs, clip.endMs] : [];
    }).toEqual([100, 2100]);

    await clipOnTrack(page, 'Text').first().click();
    await page.keyboard.press('Control+0');
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const stage = await page.locator('.konvajs-content').first().boundingBox();
    expect(stage).not.toBeNull();
    const zoom = Math.min(stage!.width / 1080, stage!.height / 1920) * 0.85;
    const viewportX = (stage!.width - 1080 * zoom) / 2;
    const viewportY = (stage!.height - 1920 * zoom) / 2;
    const handleX = stage!.x + viewportX + 280 * zoom;
    const handleY = stage!.y + viewportY + 350 * zoom;
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    await page.mouse.move(handleX + 110 * zoom, handleY + 25 * zoom, { steps: 8 });
    await page.mouse.up();
    // Whole-client-pixel pointer moves can quantize the fitted drag by one
    // font unit.
    await expect.poll(() => {
      const fontSize = mocks.savedClips().find((clip) => clip.id === 'text-1')?.fontSize;
      return fontSize !== undefined && Math.abs(fontSize - 48) <= 1;
    }).toBe(true);
    const resizedText = mocks.savedClips().find((clip) => clip.id === 'text-1');
    expect(resizedText?.width).toBeGreaterThan(320);
    expect(resizedText?.width).toBeLessThan(340);
    expect(resizedText?.height).toBeGreaterThan(70);
    expect(resizedText?.height).toBeLessThan(80);

    await clipOnTrack(page, 'Shape').first().click();
    await page.getByRole('radio', { name: 'Gradient', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-1')?.fillGradient?.stops.length).toBe(2);

    await clipOnTrack(page, 'Text').first().click();
    await page.getByRole('radio', { name: 'Justify', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-1')?.align).toBe('justify');

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(4);
    expect(mocks.doc.version).toBe(9);
    expect(mocks.doc.outputs[0].tracks.filter((track) => track.type === 'video')).toHaveLength(3);
    expect(mocks.savedClips().find((clip) => clip.id === duplicateId)).toMatchObject({ startMs: 100, endMs: 2100 });
    const persistedText = mocks.savedClips().find((clip) => clip.id === 'text-1');
    expect(persistedText).toMatchObject({ align: 'justify' });
    // Persist exactly what the fitted drag committed, whatever the one-unit
    // quantization rounded it to.
    expect(persistedText?.fontSize).toBe(resizedText?.fontSize);
    expect(persistedText?.width).toBeGreaterThan(320);
    expect(persistedText?.width).toBeLessThan(340);
    expect(persistedText?.height).toBeGreaterThan(70);
    expect(persistedText?.height).toBeLessThan(80);
    expect(mocks.savedClips().find((clip) => clip.id === 'shape-1')?.fillGradient?.stops).toHaveLength(2);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

const animationClipboardDoc = (): DesignerDocSnapshot => ({
  version: 15,
  mode: 'video',
  outputs: [{
    id: 'animation-clipboard-output',
    width: 400,
    height: 300,
    durationMs: 4000,
    tracks: [
      {
        id: 'shape-target-track', type: 'shape', name: 'shape target',
        clips: [{
          id: 'shape-target', shape: 'rect', fill: '#ff0000', fileId: 'shape-file',
          startMs: 0, endMs: 2000, x: 220, y: 180, width: 50, height: 30,
          speed: 1.5, speedCurve: [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 2 }],
        }],
      },
      {
        id: 'text-target-track', type: 'text', name: 'target',
        clips: [{
          id: 'text-target', text: 'TARGET', fileId: 'target-file',
          startMs: 0, endMs: 2000, x: 180, y: 100, width: 120, height: 40,
          rotation: 5, fontSize: 12, volume: 0.8, fadeInMs: 100, fadeOutMs: 200,
        }],
      },
      {
        id: 'animation-source-track', type: 'text', name: 'source',
        clips: [{
          id: 'animation-source', text: 'SOURCE', fileId: 'source-file',
          startMs: 0, endMs: 4000, x: 20, y: 20, width: 80, height: 40, fontSize: 20,
          keyframes: [
            {
              tMs: 0,
              props: { x: 20, y: 20, width: 80, height: 40, rotation: 0, opacity: 1, fontSize: 20 },
              ease: { out: [0.2, 0.8] },
            },
            {
              tMs: 2000,
              props: { x: 60, y: 40, width: 40, height: 20, rotation: 0, opacity: 1, fontSize: 40 },
              ease: { in: [0.7, 0.1] },
            },
            {
              tMs: 4000,
              props: { x: 20, y: 20, width: 80, height: 40, rotation: 0, opacity: 1, fontSize: 20 },
            },
          ],
          motionPath: {
            points: [{ x: 60, y: 40, tMs: 0 }, { x: 100, y: 40, tMs: 4000 }],
            ease: 'easeInOut', followRotation: true,
          },
          textReveal: { mode: 'chars', durationMs: 2000 },
        }],
      },
    ],
  }],
});

test.describe('Designer animation clipboard (mocked local document)', () => {
  test('copies target-relative animation with atomic Undo, reload persistence, and frame parity', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mocks = new DesignerMocks();
    mocks.doc = animationClipboardDoc();
    mocks.name = 'Animation clipboard E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await fitDesignerCanvas(page);

    await clipOnTrack(page, 'Source').click({ button: 'right' });
    await page.getByLabel('Video timeline').getByRole('button', { name: 'Copy Animation', exact: true }).click();
    await expect(page.getByText('Animation copied', { exact: true })).toBeVisible();

    await clipOnTrack(page, 'Target').click();
    await page.getByRole('button', { name: 'Paste Animation', exact: true }).click();
    await expect(page.getByText('Animation pasted to 1 clip(s)', { exact: true })).toBeVisible();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-target')?.motionPath).toBeDefined();
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Undo/ }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-target')?.keyframes).toBeUndefined();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-target')?.motionPath).toBeUndefined();

    await clipOnTrack(page, 'Target').click();
    await clipOnTrack(page, 'Shape target').click({ modifiers: ['Shift'] });
    await clipOnTrack(page, 'Target').click({ button: 'right' });
    await page.getByLabel('Video timeline').getByRole('button', { name: 'Paste Animation', exact: true }).click();
    await expect(page.getByText(/Animation pasted to 2 clip\(s\)\. Skipped:/)).toBeVisible();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-target')?.textReveal?.durationMs).toBe(1000);
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-target')?.motionPath).toBeDefined();

    const textTarget = mocks.savedClips().find((clip) => clip.id === 'text-target');
    expect(textTarget).toMatchObject({
      text: 'TARGET', fileId: 'target-file', startMs: 0, endMs: 2000,
      x: 180, y: 100, width: 120, height: 40, rotation: 5, fontSize: 12,
      volume: 0.8, fadeInMs: 100, fadeOutMs: 200,
      textReveal: { mode: 'chars', durationMs: 1000 },
      motionPath: {
        points: [{ x: 240, y: 120, tMs: 0 }, { x: 280, y: 120, tMs: 2000 }],
        ease: 'easeInOut', followRotation: true,
      },
    });
    expect(textTarget?.keyframes).toHaveLength(3);
    expect(textTarget?.keyframes?.map((keyframe) => (keyframe as { tMs: number }).tMs))
      .toEqual([0, 1000, 2000]);
    expect(textTarget?.fileId).not.toBe('source-file');

    const shapeTarget = mocks.savedClips().find((clip) => clip.id === 'shape-target');
    expect(shapeTarget).toMatchObject({
      fileId: 'shape-file', startMs: 0, endMs: 2000,
      x: 220, y: 180, width: 50, height: 30, speed: 1.5,
      motionPath: {
        points: [{ x: 245, y: 195, tMs: 0 }, { x: 285, y: 195, tMs: 2000 }],
        ease: 'easeInOut', followRotation: true,
      },
    });
    expect(shapeTarget?.textReveal).toBeUndefined();
    expect(shapeTarget?.speedCurve).toEqual([{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 2 }]);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    expect(mocks.savedClips().find((clip) => clip.id === 'text-target')?.textReveal)
      .toEqual({ mode: 'chars', durationMs: 1000 });

    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    const seek = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    for (const timeMs of [500, 1000]) {
      await seek.press('Home');
      for (let step = 0; step < timeMs / 100; step++) await seek.press('ArrowRight');
      await expect(seek).toHaveAttribute('aria-valuenow', String(timeMs));
      const renderedTarget = mocks.savedClips().find((clip) => clip.id === 'shape-target') as unknown as VideoClip;
      const props = interpolateClipWithMotionPath(renderedTarget, timeMs);
      const center = { x: Math.round(props.x + props.width / 2), y: Math.round(props.y + props.height / 2) };
      await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, center.x, center.y))
        .toEqual([255, 0, 0, 255]);
      for (const scale of [1, 2]) {
        await expect.poll(() => renderedFrameRgba(framePage, mocks, center.x, center.y, timeMs, scale))
          .toEqual([255, 0, 0, 255]);
      }
    }
    await framePage.close();
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('repeats Pulse in exported frames after the first cycle', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = animationClipboardDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);
    await clipOnTrack(page, 'Shape target').click();
    await page.getByRole('button', { name: 'Pulse', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-target')?.keyframes
      ?.every((frame) => (frame as { animationPreset?: { loop?: boolean } }).animationPreset?.loop === true)).toBe(true);

    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    expect(await renderedFrameRgba(framePage, mocks, 219, 190, 0)).not.toEqual([255, 0, 0, 255]);
    expect(await renderedFrameRgba(framePage, mocks, 219, 190, 300)).toEqual([255, 0, 0, 255]);
    expect(await renderedFrameRgba(framePage, mocks, 219, 190, 900)).toEqual([255, 0, 0, 255]);
    await framePage.close();
    mocks.expectClean();
  });
});

test.describe('Designer Elements workspace (mocked stock and storage)', () => {
  test('static search, click insertion, vector import, and drag placement share one path', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticElementsDoc();
    mocks.name = 'Static Elements E2E';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await openElements(page);

    const search = page.getByPlaceholder('Search photos...');
    await search.fill('mountain');
    await page.getByLabel('Filter by orientation').selectOption('landscape');
    await expect.poll(() => mocks.stockSearches.some((request) =>
      request.includes('query=mountain') && request.includes('orientation=landscape')
    )).toBe(true);

    await page.getByRole('button', { name: 'QA stock photo', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.length).toBe(2);
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({ id: 'existing-text', text: 'Keep this image design' });
    expect(mocks.doc.outputs[0].children![1]).toMatchObject({
      type: 'image', src: STOCK_PHOTO_URL, x: 40, y: 110, width: 320, height: 80,
      naturalWidth: 1600, naturalHeight: 400,
    });
    expect(mocks.stockVectorUploads).toBe(0);

    await fitDesignerCanvas(page);
    await dragStockAssetToDocumentPoint(page, 'QA stock photo', 400, 300, 100, 100);
    await expect.poll(() => mocks.doc.outputs[0].children?.length).toBe(3);
    const draggedPhoto = mocks.doc.outputs[0].children![2];
    expect(draggedPhoto).toMatchObject({
      type: 'image', src: STOCK_PHOTO_URL, width: 320, height: 80,
    });
    expect(draggedPhoto.y).toBeGreaterThanOrEqual(55);
    expect(draggedPhoto.y).toBeLessThanOrEqual(65);
    expect(draggedPhoto.x).toBeGreaterThanOrEqual(-65);
    expect(draggedPhoto.x).toBeLessThanOrEqual(-55);
    await openElements(page, 'Vectors');
    await page.getByRole('button', { name: 'QA outline vector', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.length).toBe(4);
    expect(mocks.doc.outputs[0].children![3]).toMatchObject({
      type: 'image', src: IMPORTED_VECTOR_URL, fileId: 'vector-file-1',
    });
    expect(mocks.stockVectorUploads).toBe(1);
    await openElements(page);
    await expect(search).toHaveValue('mountain');

    const imageModeWarning = 'This media requires a video design. Your image design has not been changed.';
    await openElements(page, 'Videos');
    await page.getByRole('button', { name: 'QA stock video', exact: true }).click();
    await expect(page.getByText(imageModeWarning).last()).toBeVisible();
    await dragStockAssetToDocumentPoint(page, 'QA stock video', 400, 300, 200, 150);
    await expect(page.getByText(imageModeWarning).last()).toBeVisible();
    expect(mocks.doc.mode).toBe('image');
    expect(mocks.doc.outputs[0].children).toHaveLength(4);

    await openElements(page, 'Audio');
    await page.getByRole('button', { name: 'Use', exact: true }).click();
    await expect(page.getByText(imageModeWarning).last()).toBeVisible();
    expect(mocks.doc.mode).toBe('image');
    expect(mocks.doc.outputs[0].children).toHaveLength(4);

    await openElements(page, 'Stickers');
    await page.getByRole('button', { name: 'QA animated sticker', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.length).toBe(5);
    await expect.poll(() => mocks.doc.outputs[0].children![4]?.naturalWidth).toBe(8);
    expect(mocks.doc.outputs[0].children![4]).toMatchObject({
      type: 'image', src: ASYMMETRIC_URL, width: 8, height: 2, naturalWidth: 8, naturalHeight: 2,
    });

    await page.getByRole('menuitem', { name: 'Insert', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Sticker…', exact: true }).click();
    await page.getByTestId('media-picker').getByRole('button', { name: 'QA animated sticker', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.length).toBe(6);
    await expect.poll(() => mocks.doc.outputs[0].children![5]?.naturalWidth).toBe(8);
    expect(mocks.doc.outputs[0].children![5]).toMatchObject({
      type: 'image', src: ASYMMETRIC_URL, width: 8, height: 2, naturalWidth: 8, naturalHeight: 2,
    });
    expect(mocks.doc.mode).toBe('image');
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({ id: 'existing-text', text: 'Keep this image design' });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
  test('Elements photo drag replaces the highlighted static image without inserting', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].children![0].src = TRANSPARENT_IMAGE_URL;
    mocks.doc.outputs[0].children![0].fileId = 'elements-old-file';
    mocks.name = 'Static Elements Replace E2E';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await openElements(page);
    await fitDesignerCanvas(page);

    await dragStockAssetToDocumentPoint(page, 'QA stock photo', 400, 300, 200, 100);

    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.src).toBe(STOCK_PHOTO_URL);
    expect(mocks.doc.outputs[0].children).toHaveLength(1);
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({
      id: 'static-image', src: STOCK_PHOTO_URL,
      x: 100, y: 50, width: 200, height: 100,
      naturalWidth: 1600, naturalHeight: 400,
      fitMode: 'cover', focalPoint: { x: 0.75, y: 0.5 },
    });
    expect(mocks.stockVectorUploads).toBe(0);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer animated stock media (local non-paid fixture)', () => {
  test('MP4 sticker picker insertion plays, seeks, saves and reopens as a video clip', async ({ page }) => {
    const mocks = new DesignerMocks();
    await mocks.install(page);
    await openDesigner(page, mocks);

    await page.getByRole('menuitem', { name: 'Insert', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Sticker…', exact: true }).click();
    await page.getByRole('button', { name: 'QA animated sticker', exact: true }).click();
    await expect.poll(() => mocks.savedClips()[0]?.mediaType).toBe('video');
    expect(mocks.doc.outputs[0].tracks[0]).toMatchObject({ type: 'video' });
    expect(mocks.savedClips()[0]).toMatchObject({
      src: STOCK_STICKER_URL,
      startMs: 0,
      endMs: 4000,
      x: 180,
      y: 320,
      width: 720,
      height: 1280,
      naturalWidth: 720,
      naturalHeight: 1280,
    });
    expect(mocks.doc.outputs[0].tracks.some((track) => track.type === 'image')).toBe(false);

    await expectRealPlayback(page);
    const seek = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    await seek.press('Home');
    await seek.press('Shift+ArrowRight');
    await expect.poll(() => page.locator('video').first().evaluate((element: HTMLVideoElement) => element.currentTime))
      .toBeGreaterThan(0.75);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);
    expect(mocks.savedClips()[0]).toMatchObject({
      src: STOCK_STICKER_URL,
      mediaType: 'video',
      endMs: 4000,
      width: 720,
      height: 1280,
      naturalWidth: 720,
      naturalHeight: 1280,
    });
    await expectRealPlayback(page);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('MP4 sticker drag insertion plays, seeks, saves and reopens as a video clip', async ({ page }) => {
    const mocks = new DesignerMocks();
    await mocks.install(page);
    await openDesigner(page, mocks);

    await openElements(page, 'Stickers');
    await fitDesignerCanvas(page);
    await dragStockAssetToDocumentPoint(page, 'QA animated sticker', 1080, 1920, 400, 500);
    await expect.poll(() => mocks.savedClips()[0]?.mediaType).toBe('video');
    expect(mocks.doc.outputs[0].tracks[0]).toMatchObject({ type: 'video' });
    expect(mocks.savedClips()[0]).toMatchObject({
      src: STOCK_STICKER_URL,
      startMs: 0,
      endMs: 4000,
      width: 720,
      height: 1280,
      naturalWidth: 720,
      naturalHeight: 1280,
    });
    // The sticker is centred on document point (400, 500). Drag events report
    // whole client pixels, so allow one screen pixel of truncation, converted
    // to document units at the fitted zoom — a fixed document-pixel range is
    // wrong whenever the fitted zoom changes.
    const stageBox = await page.locator('.konvajs-content').first().boundingBox();
    if (!stageBox) throw new Error('Canvas has no bounding box');
    const dragZoom = Math.min(stageBox.width / 1080, stageBox.height / 1920) * 0.85;
    const draggedClip = mocks.savedClips()[0];
    expect(Math.abs(draggedClip.x + draggedClip.width / 2 - 400)).toBeLessThanOrEqual(1 / dragZoom);
    expect(Math.abs(draggedClip.y + draggedClip.height / 2 - 500)).toBeLessThanOrEqual(1 / dragZoom);
    expect(mocks.doc.outputs[0].tracks.some((track) => track.type === 'image')).toBe(false);

    await expectRealPlayback(page);
    const seek = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    await seek.press('Home');
    await seek.press('Shift+ArrowRight');
    await expect.poll(() => page.locator('video').first().evaluate((element: HTMLVideoElement) => element.currentTime))
      .toBeGreaterThan(0.75);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);
    expect(mocks.savedClips()[0]).toMatchObject({
      src: STOCK_STICKER_URL,
      mediaType: 'video',
      endMs: 4000,
      width: 720,
      height: 1280,
      naturalWidth: 720,
      naturalHeight: 1280,
    });
    await expectRealPlayback(page);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer video Inspector and timeline essentials (mocked local document)', () => {
  test('shape gradients and strokes paint, persist, export, and match preview pixels', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = essentialsDoc();
    mocks.name = 'Video shape gradient E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await fitDesignerCanvas(page);
    await clipOnTrack(page, 'Shape').click();
    await page.getByRole('radio', { name: 'Gradient', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient?.stops.length).toBe(2);

    await page.getByRole('button', { name: '#FFFFFF', exact: true }).click();
    const hex = page.getByRole('textbox', { name: 'Hex color', exact: true });
    await hex.fill('#0000FF80');
    await hex.press('Enter');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient?.stops[1].color).toBe('#0000FF80');

    await expect.poll(async () => (await canvasRgbaAtDocumentPoint(page, 400, 300, 210, 60))[0]).toBeGreaterThan(200);
    await expect.poll(async () => (await canvasRgbaAtDocumentPoint(page, 400, 300, 210, 60))[2]).toBeLessThan(40);
    const middle = await canvasRgbaAtDocumentPoint(page, 400, 300, 250, 60);
    expect(middle[0]).toBeGreaterThan(80);
    expect(middle[2]).toBeGreaterThan(30);
    const right = await canvasRgbaAtDocumentPoint(page, 400, 300, 290, 60);
    expect(right[0]).toBeLessThan(40);
    expect(right[2]).toBeGreaterThan(80);
    expect(right[2]).toBeLessThan(180);

    const setRange = async (name: string, value: number) => {
      await page.getByRole('slider', { name, exact: true }).evaluate((element, next) => {
        const input = element as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(next));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);
    };
    await setRange('Angle', 90);
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient?.angle).toBe(90);
    await expect.poll(async () => (await canvasRgbaAtDocumentPoint(page, 400, 300, 250, 30))[0]).toBeGreaterThan(200);
    const bottom = await canvasRgbaAtDocumentPoint(page, 400, 300, 250, 110);
    expect(bottom[2]).toBeGreaterThan(80);
    expect(bottom[2]).toBeLessThan(180);

    await page.getByRole('radio', { name: 'Radial', exact: true }).click();
    await setRange('Focal X', 25);
    await setRange('Focal Y', 75);
    await expect.poll(() => {
      const gradient = mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient;
      return gradient ? [gradient.type, gradient.focalX, gradient.focalY] : [];
    }).toEqual(['radial', 0.25, 0.75]);
    // The focal stop is sampled through the fitted canvas; at this zoom the
    // white centre rasterises to red ~236, so require clearly-white rather
    // than a literal 255.
    await expect.poll(async () => (await canvasRgbaAtDocumentPoint(page, 400, 300, 225, 95))[0]).toBeGreaterThan(230);
    const radialEdge = await canvasRgbaAtDocumentPoint(page, 400, 300, 290, 30);
    expect(radialEdge[2]).toBeGreaterThan(80);
    expect(radialEdge[2]).toBeLessThan(180);

    const stroke = page.getByRole('group', { name: 'Stroke', exact: true });
    await stroke.getByRole('button', { name: '#ff0000', exact: true }).click();
    const strokeHex = page.getByRole('textbox', { name: 'Hex color', exact: true });
    await strokeHex.fill('#123456');
    await strokeHex.press('Enter');
    const width = stroke.getByRole('spinbutton', { name: 'Width', exact: true });
    const deselectCanvas = async () => {
      await page.getByRole('application', { name: 'Design canvas', exact: true }).press('Escape');
      await expect(stroke).toHaveCount(0);
    };
    await width.fill('6');
    await width.press('Tab');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')).toMatchObject({
      stroke: '#123456', strokeWidth: 6,
    });
    await deselectCanvas();
    // Sample the centre of the left stroke band (the shape edge itself): a
    // 6px stroke spans doc x 197–203, so this point stays solid stroke even
    // when the sampled canvas pixel rounds one device pixel off.
    await expect.poll(async () => canvasRgbaAtOutputPoint(page, 400, 300, 200, 60))
      .toEqual([18, 52, 86, 255]);

    await clipOnTrack(page, 'Shape').click();
    await width.fill('0');
    await width.press('Tab');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')).toMatchObject({
      stroke: '#123456', strokeWidth: 0,
    });
    await deselectCanvas();
    // At width 0 the same point shows what lies beneath the old stroke band:
    // the gradient's dark-blue outer stop at the shape edge, or the black
    // artboard just outside it — never the stroke's red/green channels.
    await expect.poll(async () => (await canvasRgbaAtOutputPoint(page, 400, 300, 200, 60))[0])
      .toBeLessThan(10);
    await expect.poll(async () => (await canvasRgbaAtOutputPoint(page, 400, 300, 200, 60))[1])
      .toBeLessThan(10);

    await clipOnTrack(page, 'Shape').click();
    await width.fill('6');
    await width.press('Tab');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')).toMatchObject({
      stroke: '#123456', strokeWidth: 6,
    });

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    expect(mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient).toEqual({
      type: 'radial',
      angle: 90,
      focalX: 0.25,
      focalY: 0.75,
      stops: [{ offset: 0, color: '#ff0000' }, { offset: 1, color: '#0000FF80' }],
    });
    expect(mocks.savedClips().find((clip) => clip.id === 'shape-original')).toMatchObject({
      stroke: '#123456', strokeWidth: 6,
    });
    await expect.poll(async () => (await canvasRgbaAtOutputPoint(page, 400, 300, 225, 95))[0]).toBeGreaterThan(200);
    await expect.poll(async () => (await canvasRgbaAtOutputPoint(page, 400, 300, 225, 95))[2]).toBeLessThan(40);
    await expect.poll(async () => canvasRgbaAtOutputPoint(page, 400, 300, 200, 60))
      .toEqual([18, 52, 86, 255]);

    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    const frameFocal = await renderedFrameRgba(framePage, mocks, 225, 95);
    expect(frameFocal[0]).toBeGreaterThan(240);
    expect(frameFocal[2]).toBeLessThan(20);
    const frameEdge = await renderedFrameRgba(framePage, mocks, 290, 30);
    expect(frameEdge[2]).toBeGreaterThan(80);
    expect(frameEdge[2]).toBeLessThan(180);
    expect(await renderedFrameRgba(framePage, mocks, 202, 60)).toEqual([18, 52, 86, 255]);
    await framePage.close();

    await clipOnTrack(page, 'Shape').click();
    await page.getByRole('radio', { name: 'Solid', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')?.fillGradient).toBeUndefined();
    await expect.poll(async () => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 60)).toEqual([255, 0, 0, 255]);

    await page.keyboard.press('Control+e');
    await page.getByRole('button', { name: 'Next: Choose Folder', exact: true }).click();
    await page.getByRole('button', { name: 'Next: Export 1 file', exact: true }).click();
    await page.getByRole('button', { name: 'Start Render', exact: true }).click();
    await expect(page.getByText('Render Complete', { exact: true })).toBeVisible();
    const composition = mocks.renderRequests[0].composition as DesignerDocSnapshot['outputs'][0];
    const exportedShape = composition.tracks.find((track) => track.type === 'shape')
      ?.clips.find((clip) => clip.id === 'shape-original');
    expect(exportedShape).toMatchObject({ stroke: '#123456', strokeWidth: 6 });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('keeps six-track compact, collapsed, resized, and editing workflows intact', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const mocks = new DesignerMocks();
    mocks.doc = manyTracksDoc();
    mocks.name = 'Video timeline workspace E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await fitDesignerCanvas(page);

    const canvas = page.locator('.designer-canvas-container').first();
    const timeline = page.getByRole('toolbar', { name: 'Video timeline', exact: true });
    const trackRegion = page.getByRole('region', { name: 'Timeline tracks', exact: true });
    const canvasHeight = async () => (await canvas.boundingBox())!.height;
    const regionHeight = async () => (await trackRegion.boundingBox())!.height;
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(7);
    const comfortableRegion = await regionHeight();
    const canvasBox = await canvas.boundingBox();
    const timelineBox = await timeline.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(timelineBox).not.toBeNull();
    expect(canvasBox!.y + canvasBox!.height).toBeLessThanOrEqual(timelineBox!.y + 1);

    const comfortableRow = timelineTrackRow(page, 'Image main');
    await page.getByRole('button', { name: 'Collapse track: Image main', exact: true }).click();
    await expect(comfortableRow).toHaveAttribute('data-collapsed', 'true');
    const comfortableExpand = page.getByRole('button', { name: 'Expand track: Image main', exact: true });
    const comfortableLock = comfortableRow.getByRole('button', { name: 'Lock track', exact: true });
    const comfortableName = comfortableRow.getByTitle('Image main', { exact: true });
    const expandBox = await comfortableExpand.boundingBox();
    const lockBox = await comfortableLock.boundingBox();
    const nameBox = await comfortableName.boundingBox();
    expect(expandBox).not.toBeNull();
    expect(lockBox).not.toBeNull();
    expect(nameBox).not.toBeNull();
    expect(nameBox!.width).toBeGreaterThan(0);
    expect(expandBox!.y + expandBox!.height).toBeLessThanOrEqual(lockBox!.y);
    await comfortableExpand.click({ position: { x: expandBox!.width - 1, y: expandBox!.height / 2 } });
    await expect(comfortableRow).toHaveAttribute('data-collapsed', 'false');
    await expect(comfortableLock).toHaveAttribute('aria-pressed', 'false');

    const compactToggle = page.getByRole('button', { name: 'Compact tracks', exact: true });
    await compactToggle.click();
    await expect(compactToggle).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(regionHeight).toBe(comfortableRegion - 108);
    await expect.poll(canvasHeight).toBe(240);
    await expect(timelineTrackRow(page, 'Text main')).toHaveAttribute('style', /height: 38px/);

    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(canvasHeight).toBeGreaterThan(240);
    const compactCanvas = await canvasHeight();
    await compactToggle.click();
    await expect(compactToggle).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(regionHeight).toBe(comfortableRegion);
    const comfortableTallCanvas = await canvasHeight();
    expect(comfortableTallCanvas).toBeLessThan(compactCanvas - 60);
    await compactToggle.click();
    await expect(compactToggle).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(canvasHeight).toBeGreaterThan(comfortableTallCanvas + 60);
    await expect.poll(regionHeight).toBe(comfortableRegion - 108);
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect.poll(canvasHeight).toBe(240);

    const imageClip = timelineTrackRow(page, 'Image main').getByRole('slider', { name: 'Clip', exact: true });
    await imageClip.click();
    await trackRegion.evaluate((element) => { element.scrollTop = 24; });
    const collapseImage = page.getByRole('button', { name: 'Collapse track: Image main', exact: true });
    await collapseImage.scrollIntoViewIfNeeded();
    const beforeCollapse = await trackRegion.evaluate((element) => element.scrollTop);
    await collapseImage.click();
    await expect(timelineTrackRow(page, 'Image main')).toHaveAttribute('data-collapsed', 'true');
    expect(await trackRegion.evaluate((element) => element.scrollTop)).toBe(beforeCollapse);
    await expect(page.getByRole('button', { name: 'Split clip', exact: true })).toBeVisible();
    const expandImage = page.getByRole('button', { name: 'Expand track: Image main', exact: true });
    await expandImage.scrollIntoViewIfNeeded();
    const beforeExpand = await trackRegion.evaluate((element) => element.scrollTop);
    await expandImage.click();
    expect(await trackRegion.evaluate((element) => element.scrollTop)).toBe(beforeExpand);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(7);

    await page.getByRole('button', { name: 'Collapse all tracks', exact: true }).click();
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Split clip', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Expand all tracks', exact: true }).click();
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(7);

    const separator = page.getByRole('separator', { name: 'Resize timeline', exact: true });
    await separator.press('Home');
    await expect.poll(regionHeight).toBe(120);
    const beforeKeyboard = await regionHeight();
    await separator.press('ArrowUp');
    await expect.poll(regionHeight).toBe(beforeKeyboard + 16);
    const separatorBox = await separator.boundingBox();
    expect(separatorBox).not.toBeNull();
    const splitterStart = {
      x: separatorBox!.x + separatorBox!.width / 2,
      y: separatorBox!.y + separatorBox!.height / 2,
    };
    await page.mouse.move(splitterStart.x, splitterStart.y);
    await page.mouse.down();
    await page.mouse.move(splitterStart.x, splitterStart.y - 40, { steps: 4 });
    await page.mouse.up();
    await expect.poll(regionHeight).toBe(beforeKeyboard + 56);

    await page.getByRole('button', { name: 'Collapse track: Image main', exact: true }).click();
    const savedHeight = await regionHeight();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Compact tracks', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(timelineTrackRow(page, 'Image main')).toHaveAttribute('data-collapsed', 'true');
    await expect.poll(regionHeight).toBe(savedHeight);
    await page.getByRole('button', { name: 'Expand track: Image main', exact: true }).click();

    await page.setViewportSize({ width: 1100, height: 700 });
    await separator.press('End');
    const maximum = Number(await separator.getAttribute('aria-valuemax'));
    await expect.poll(regionHeight).toBe(maximum);
    expect(await canvasHeight()).toBeGreaterThan(100);
    await timeline.getByRole('button', { name: 'Enter full screen', exact: true }).click();
    await expect(timeline.getByRole('button', { name: 'Exit full screen', exact: true })).toBeVisible();
    await expect(separator).toBeVisible();
    expect(await canvasHeight()).toBeGreaterThan(100);
    await timeline.getByRole('button', { name: 'Exit full screen', exact: true }).click();

    await imageClip.click();
    const split = page.getByRole('button', { name: 'Split clip', exact: true });
    const seek = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    await seek.press('Home');
    await seek.press('Shift+ArrowRight');
    await expect(split).toBeEnabled();
    await split.click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips.length).toBe(2);

    const trimEnd = timelineTrackRow(page, 'Image main')
      .getByRole('slider', { name: 'Trim clip end', exact: true }).first();
    const trimBox = await trimEnd.boundingBox();
    expect(trimBox).not.toBeNull();
    await page.mouse.move(trimBox!.x + trimBox!.width / 2, trimBox!.y + trimBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(trimBox!.x - 20, trimBox!.y + trimBox!.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[0].endMs).toBeLessThan(1000);

    await timelineTrackRow(page, 'Text main').getByRole('button', { name: 'Cut transition', exact: true }).click();
    await page.getByRole('dialog', { name: 'Transition', exact: true })
      .getByRole('button', { name: 'Fade', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[2].clips[0].transitionOut?.type).toBe('fade');

    await page.getByRole('button', { name: 'Collapse track: Image main', exact: true }).click();
    const source = timelineTrackRow(page, 'Extra 1').getByRole('slider', { name: 'Clip', exact: true });
    const target = timelineTrackRow(page, 'Extra 2');
    await source.scrollIntoViewIfNeeded();
    await target.scrollIntoViewIfNeeded();
    const dragViewport = await trackRegion.boundingBox();
    const targetBefore = await target.boundingBox();
    expect(targetBefore).not.toBeNull();
    expect(dragViewport).not.toBeNull();
    // Center the target row in the track region. A row at the bottom edge
    // triggers the timeline's drag auto-scroll, which drops the copy on the
    // next row instead of the target row.
    await trackRegion.evaluate((element, delta) => { element.scrollTop += delta; },
      targetBefore!.y + targetBefore!.height / 2 - (dragViewport!.y + dragViewport!.height / 2));
    const sourceBox = await source.boundingBox();
    const targetBox = await target.boundingBox();
    expect(sourceBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    const sourceX = Math.max(
      sourceBox!.x + 8,
      Math.min(sourceBox!.x + sourceBox!.width / 2, dragViewport!.x + dragViewport!.width - 24)
    );
    await page.keyboard.down('Alt');
    await page.mouse.move(sourceX, sourceBox!.y + sourceBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox!.x + 180, targetBox!.y + targetBox!.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await expect.poll(() => mocks.doc.outputs[0].tracks[4].clips.some((clip) => clip.id === 'extra-clip-1')).toBe(true);
    await page.getByRole('button', { name: 'Expand track: Image main', exact: true }).click();

    const autoScrollClip = timelineTrackRow(page, 'Extra 3').getByRole('slider', { name: 'Clip', exact: true });
    await autoScrollClip.scrollIntoViewIfNeeded();
    await trackRegion.evaluate((element) => { element.scrollLeft = 0; });
    const autoScrollBox = await autoScrollClip.boundingBox();
    const scrollRect = await trackRegion.boundingBox();
    expect(autoScrollBox).not.toBeNull();
    expect(scrollRect).not.toBeNull();
    // The clip is wider than the visible track area, so grab it near its visible left edge.
    await page.mouse.move(autoScrollBox!.x + 24, autoScrollBox!.y + autoScrollBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(scrollRect!.x + scrollRect!.width - 4, autoScrollBox!.y + autoScrollBox!.height / 2, { steps: 8 });
    await page.waitForTimeout(800);
    await page.mouse.up();
    await expect.poll(() => trackRegion.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);

    await saveDesign(page);
    expect(mocks.generatePosts).toHaveLength(0);
    expect(mocks.renderRequests).toHaveLength(0);
    mocks.expectClean();
  });

  test('timeline tools, image replacement/removal, radius/text styles, and save/reload', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mocks = new DesignerMocks();
    mocks.doc = essentialsDoc();
    mocks.name = 'Video essentials E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(3);

    await clipOnTrack(page, 'Image').click();
    const split = page.getByRole('button', { name: 'Split clip', exact: true });
    await expect(split).toBeDisabled();
    const seek = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    await seek.press('Home');
    await seek.press('Shift+ArrowRight');
    await expect(split).toBeEnabled();
    await split.click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips.length).toBe(2);
    expect(mocks.doc.outputs[0].tracks[0].clips.map((clip) => [clip.startMs, clip.endMs])).toEqual([
      [0, 1000], [1000, 4000],
    ]);

    for (const [trim, expectedLabel] of [
      [page.getByRole('slider', { name: 'Trim clip end', exact: true }).first(), 'Trim clip end'],
      [page.getByRole('slider', { name: 'Trim clip start', exact: true }).nth(1), 'Trim clip start'],
    ] as const) {
      const box = await trim.boundingBox();
      expect(box).not.toBeNull();
      const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
      const hitLabel = await page.evaluate(({ x, y }) =>
        document.elementFromPoint(x, y)?.getAttribute('aria-label'), point);
      expect(hitLabel).toBe(expectedLabel);
      await page.mouse.click(point.x, point.y);
      await expect(page.getByRole('dialog', { name: 'Transition', exact: true })).toHaveCount(0);
    }

    await page.getByRole('button', { name: 'Duplicate clip', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips.length).toBe(3);
    await page.getByRole('button', { name: 'Delete clip', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips.length).toBe(2);
    await page.getByRole('button', { name: 'Cut transition', exact: true }).click();
    await page.getByRole('dialog', { name: 'Transition', exact: true })
      .getByRole('button', { name: 'Fade', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[0].transitionOut?.type).toBe('fade');
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[1].transitionIn?.type).toBe('fade');
    await page.getByRole('spinbutton', { name: 'Duration (seconds)', exact: true }).fill('8');
    await expect.poll(() => mocks.doc.outputs[0].durationMs).toBe(8000);

    await clipOnTrack(page, 'Image').nth(1).click();
    const beforeReplacement = mocks.doc.outputs[0].tracks[0].clips[1];
    await page.getByRole('button', { name: 'Replace image…', exact: true }).click();
    await page.getByText('replacement-image.png', { exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[1]?.src).toBe(REPLACEMENT_IMAGE_URL);
    const replaced = mocks.doc.outputs[0].tracks[0].clips[1];
    expect(replaced).toMatchObject({
      id: beforeReplacement.id,
      originId: beforeReplacement.originId,
      startMs: beforeReplacement.startMs,
      endMs: beforeReplacement.endMs,
      x: beforeReplacement.x,
      y: beforeReplacement.y,
      width: beforeReplacement.width,
      height: beforeReplacement.height,
      keyframes: beforeReplacement.keyframes,
      filters: beforeReplacement.filters,
      fileId: 'replacement-image-file',
      mediaType: 'image',
      naturalWidth: 8,
      naturalHeight: 2,
    });
    expect(replaced.crop).toEqual(beforeReplacement.crop);
    expect(replaced.originalSrc).toBeUndefined();
    expect(replaced.originalFileId).toBeUndefined();
    expect(replaced.smartFilters).toBeUndefined();

    await page.getByRole('button', { name: 'Remove Background', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Processing...', exact: true })).toBeVisible();
    const review = page.getByRole('dialog', { name: 'Review background removal', exact: true });
    await expect(review).toBeVisible();
    await expect(review.getByRole('img', { name: 'Before', exact: true })).toBeVisible();
    await expect(review.getByRole('img', { name: 'After', exact: true })).toBeVisible();
    expect(mocks.doc.outputs[0].tracks[0].clips[1]?.src).toBe(REPLACEMENT_IMAGE_URL);
    await review.getByRole('radio', { name: 'Preserve frame', exact: true }).click();
    await review.getByRole('button', { name: 'Apply result', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[1]?.maskSrc).toContain('/mock-masks/');
    expect(mocks.backgroundRemovalPosts).toHaveLength(1);
    expect(JSON.parse(mocks.backgroundRemovalPosts[0])).toEqual({ imageUrl: REPLACEMENT_IMAGE_URL });
    const transparent = mocks.doc.outputs[0].tracks[0].clips[1];
    expect(transparent.id).toBe(beforeReplacement.id);
    expect(transparent.src).toBe(REPLACEMENT_IMAGE_URL);
    expect(transparent.filters).toEqual(beforeReplacement.filters);
    expect(transparent.smartFilters).toBeUndefined();
    expect(transparent.originalSrc).toBe(REPLACEMENT_IMAGE_URL);
    expect(transparent.originalFileId).toBe('replacement-image-file');
    expect(transparent.maskEnabled).toBe(true);
    expect(transparent.fitMode).toBe('contain');
    expect(transparent).toMatchObject({
      x: beforeReplacement.x,
      y: beforeReplacement.y,
      width: beforeReplacement.width,
      height: beforeReplacement.height,
    });

    await clipOnTrack(page, 'Shape').click();
    await page.getByRole('button', { name: 'Per corner', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Top right', exact: true }).fill('18');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'shape-original')?.borderRadius)
      .toEqual([0, 18, 0, 0]);

    await clipOnTrack(page, 'Text').click();
    for (const [label, fontWeight, fontStyle] of [
      ['Bold', 700, 'normal'],
      ['Italic', 400, 'italic'],
      ['Bold Italic', 700, 'italic'],
      ['Normal', 400, 'normal'],
      ['Bold Italic', 700, 'italic'],
    ] as const) {
      await page.getByRole('radio', { name: label, exact: true }).click();
      await expect.poll(() => {
        const clip = mocks.savedClips().find((item) => item.id === 'text-original');
        return clip ? [clip.fontWeight, clip.fontStyle] : [];
      }).toEqual([fontWeight, fontStyle]);
    }
    await page.getByRole('radio', { name: 'Gradient', exact: true }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-original')?.fillGradient?.stops.length).toBe(2);
    await page.getByRole('switch', { name: 'Outline', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Outline width', exact: true }).fill('6');
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-original')?.textStroke?.width).toBe(6);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(4);
    await expect.poll(() => mocks.dashboardJobReads).toBeGreaterThan(1);
    expect(mocks.doc.version).toBe(14);
    expect(mocks.doc.outputs[0].durationMs).toBe(8000);
    expect(mocks.doc.outputs[0].tracks[0].clips).toHaveLength(2);
    expect(mocks.doc.outputs[0].tracks[0].clips[1]).toMatchObject({
      id: beforeReplacement.id,
      originId: beforeReplacement.originId,
      startMs: 1000,
      endMs: 4000,
      src: REPLACEMENT_IMAGE_URL,
      filters: beforeReplacement.filters,
      naturalWidth: 8,
      naturalHeight: 2,
      maskSrc: expect.stringContaining('/mock-masks/'),
      maskEnabled: true,
    });
    expect(mocks.savedClips().find((clip) => clip.id === 'shape-original')?.borderRadius)
      .toEqual([0, 18, 0, 0]);
    expect(mocks.savedClips().find((clip) => clip.id === 'text-original')).toMatchObject({
      fontWeight: 700,
      fontStyle: 'italic',
      textStroke: { color: '#000000', width: 6 },
    });
    expect(mocks.savedClips().find((clip) => clip.id === 'text-original')?.fillGradient?.stops).toHaveLength(2);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer video clip arrangement (mocked local document)', () => {
  test('arranges from both menus, preserves clips, undoes atomically, locks, reloads, and exports in preview order', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mocks = new DesignerMocks();
    mocks.doc = arrangementDoc();
    mocks.name = 'Video clip arrangement E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await fitDesignerCanvas(page);

    const layout = () => mocks.doc.outputs[0].tracks.map((track) =>
      track.clips.map((clip) => clip.id)
    );
    const expectLayout = async (expected: string[][]) => {
      await expect.poll(layout).toEqual(expected);
    };
    const initial = [
      ['arrange-red', 'shared-resident'],
      ['arrange-blue'],
    ];
    const front = [
      ['shared-resident'],
      ['arrange-blue'],
      ['arrange-red'],
    ];
    const middle = [
      ['shared-resident'],
      ['arrange-red'],
      ['arrange-blue'],
    ];
    const back = [
      ['arrange-red'],
      ['shared-resident'],
      ['arrange-blue'],
    ];
    const redBefore = mocks.savedClips().find((clip) => clip.id === 'arrange-red')!;
    const contextCommand = async (trackLabel: string, command: string) => {
      await clipOnTrack(page, trackLabel).first().click({ button: 'right' });
      await page.getByRole('button', { name: command, exact: true }).click();
    };
    const trackRow = (label: string) => page
      .getByTitle(label.toLowerCase(), { exact: true })
      .first()
      .locator('xpath=ancestor::div[contains(@class,"items-stretch")][1]');

    await expectLayout(initial);
    await expect.poll(async () => canvasRgbaAtDocumentPoint(page, 400, 300, 100, 100))
      .toEqual([0, 0, 255, 255]);

    await contextCommand('Shape 1', 'Bring Forward');
    await expectLayout(front);
    await expect.poll(async () => canvasRgbaAtDocumentPoint(page, 400, 300, 100, 100))
      .toEqual([255, 0, 0, 255]);
    await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
    await expectLayout(initial);

    await contextCommand('Shape 1', 'Bring Forward');
    await expectLayout(front);
    await contextCommand('Shape 3', 'Send Backward');
    await expectLayout(middle);
    await contextCommand('Shape 2', 'Send to Back');
    await expectLayout(back);
    await contextCommand('Shape 1', 'Bring to Front');
    await expectLayout(front);

    await clipOnTrack(page, 'Shape 3').click();
    await page.getByRole('button', { name: 'Send backward', exact: true }).click();
    await expectLayout(middle);
    await clipOnTrack(page, 'Shape 2').click();
    await page.getByRole('button', { name: 'Bring forward', exact: true }).click();
    await expectLayout(front);
    await clipOnTrack(page, 'Shape 3').click();
    await page.getByRole('button', { name: 'Send to back', exact: true }).click();
    await expectLayout(back);
    await clipOnTrack(page, 'Shape 1').click();
    await page.getByRole('button', { name: 'Bring to front', exact: true }).click();
    await expectLayout(front);

    await clipOnTrack(page, 'Shape 3').click();
    await clipOnTrack(page, 'Shape 2').click({ modifiers: ['Shift'] });
    await page.getByRole('button', { name: 'Send backward', exact: true }).click();
    await expectLayout([
      ['arrange-blue'],
      ['arrange-red'],
      ['shared-resident'],
    ]);
    await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
    await expectLayout(front);

    await clipOnTrack(page, 'Shape 3').click();
    await trackRow('Shape 3').getByRole('button', { name: 'Lock track', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].tracks[2].locked).toBe(true);
    await clipOnTrack(page, 'Shape 3').click({ button: 'right' });
    for (const command of ['Bring to Front', 'Bring Forward', 'Send Backward', 'Send to Back']) {
      await expect(page.getByRole('button', { name: command, exact: true })).toBeDisabled();
    }
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expectLayout(front);
    await trackRow('Shape 3').getByRole('button', { name: 'Unlock track', exact: true }).click();

    await saveDesign(page);
    const redAfter = mocks.savedClips().find((clip) => clip.id === 'arrange-red')!;
    expect(redAfter).toMatchObject({
      startMs: redBefore.startMs,
      endMs: redBefore.endMs,
      originId: redBefore.originId,
      groupId: redBefore.groupId,
      keyframes: redBefore.keyframes,
      x: redBefore.x,
      y: redBefore.y,
      width: redBefore.width,
      height: redBefore.height,
      fill: redBefore.fill,
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    await expectLayout(front);
    await expect.poll(async () => canvasRgbaAtDocumentPoint(page, 400, 300, 100, 100))
      .toEqual([255, 0, 0, 255]);

    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    expect(await renderedFrameRgba(framePage, mocks, 100, 100)).toEqual([255, 0, 0, 255]);
    await framePage.close();
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

async function openStaticDesigner(page: Page, mocks: DesignerMocks) {
  await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Save (Ctrl+S)' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.konvajs-content').first()).toBeVisible();
}

async function fitDesignerCanvas(page: Page) {
  await page.keyboard.press('Control+0');
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

async function canvasFit(page: Page, outputWidth: number, outputHeight: number) {
  const stage = await page.locator('.konvajs-content').first().boundingBox();
  expect(stage).not.toBeNull();
  return {
    stage: stage!,
    zoom: Math.min(stage!.width / outputWidth, stage!.height / outputHeight) * 0.85,
  };
}

async function canvasDocumentPoint(
  page: Page,
  outputWidth: number,
  outputHeight: number,
  x: number,
  y: number
) {
  const { stage, zoom } = await canvasFit(page, outputWidth, outputHeight);
  return {
    x: stage.x + (stage.width - outputWidth * zoom) / 2 + x * zoom,
    y: stage.y + (stage.height - outputHeight * zoom) / 2 + y * zoom,
  };
}

async function openElements(page: Page, category: 'Photos' | 'Videos' | 'Vectors' | 'Icons' | 'Stickers' | 'Audio' = 'Photos') {
  await page.getByRole('tab', { name: 'Elements', exact: true }).click();
  await page.getByRole('tab', { name: category, exact: true }).click();
  await expect(page.locator('[data-workspace-panel="elements"]')).toBeVisible();
}

async function dragStockAssetToDocumentPoint(
  page: Page,
  name: string,
  outputWidth: number,
  outputHeight: number,
  x: number,
  y: number
) {
  const point = await canvasDocumentPoint(page, outputWidth, outputHeight, x, y);
  const canvas = page.locator('.designer-canvas-container');
  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  await page.getByRole('button', { name, exact: true }).dragTo(canvas, {
    targetPosition: { x: point.x - bounds!.x, y: point.y - bounds!.y },
  });
}

async function canvasRgbaAtDocumentPoint(
  page: Page,
  outputWidth: number,
  outputHeight: number,
  x: number,
  y: number
): Promise<number[]> {
  const point = await canvasDocumentPoint(page, outputWidth, outputHeight, x, y);
  return page.evaluate(({ x: clientX, y: clientY }) => {
    const canvas = document.elementsFromPoint(clientX, clientY)
      .find((element): element is HTMLCanvasElement => element instanceof HTMLCanvasElement);
    if (!canvas) throw new Error('No canvas at document point');
    const rect = canvas.getBoundingClientRect();
    const context = canvas.getContext('2d')!;
    const pixelX = Math.max(0, Math.min(canvas.width - 1, Math.round((clientX - rect.left) * canvas.width / rect.width)));
    const pixelY = Math.max(0, Math.min(canvas.height - 1, Math.round((clientY - rect.top) * canvas.height / rect.height)));
    return Array.from(context.getImageData(pixelX, pixelY, 1, 1).data);
  }, point);
}

// Sample the preview without assuming anything about the stage's on-screen
// layout. The Konva backing store always holds the whole artboard regardless
// of zoom, pan, or Inspector overlays, and the video output's artboard is the
// only solid opaque black rectangle on it, so locating that rectangle gives
// the exact doc → canvas-pixel mapping after any layout change (selection,
// deselect, reload).
async function canvasRgbaAtOutputPoint(
  page: Page,
  outputWidth: number,
  outputHeight: number,
  x: number,
  y: number
): Promise<number[]> {
  return page.evaluate(({ ow, oh, dx, dy }) => {
    const canvases = Array.from(document.querySelectorAll<HTMLCanvasElement>('.konvajs-content canvas'));
    const canvas = canvases.sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas) throw new Error('No designer canvas');
    const context = canvas.getContext('2d')!;
    const { width: w, height: h } = canvas;
    const data = context.getImageData(0, 0, w, h).data;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const i = (py * w + px) * 4;
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 255) {
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
      }
    }
    if (maxX < 0) throw new Error('Artboard not found on canvas');
    const sx = Math.max(0, Math.min(w - 1, Math.round(minX + dx * (maxX - minX + 1) / ow)));
    const sy = Math.max(0, Math.min(h - 1, Math.round(minY + dy * (maxY - minY + 1) / oh)));
    return Array.from(context.getImageData(sx, sy, 1, 1).data);
  }, { ow: outputWidth, oh: outputHeight, dx: x, dy: y });
}

async function renderedFrameRgba(
  page: Page,
  mocks: DesignerMocks,
  x: number,
  y: number,
  timeMs = 0,
  renderScale = 1
): Promise<number[]> {
  const output = { ...mocks.doc.outputs[0], renderScale };
  await page.setContent(buildFramePage({
    outputLiteral: escapeForScriptTag(output),
    baseUrlLiteral: '"https://app.postmill.ai"',
    baseUrl: 'https://app.postmill.ai',
    // Playwright's transpiler leaves `(0, _module.helper)` in the serialized
    // helpers; the backend build strips its own prefixes in `stripExportsNamespace`.
    script: FRAME_RENDERER_SCRIPT.replace(/\(0,\s*_[A-Za-z$][\w$]*\.([\w$]+)\)/g, '$1'),
    fontLinks: '',
  }), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as any).__FRAME_API);
  await page.evaluate((time) => (window as any).__FRAME_API.renderFrame(time), timeMs);
  return page.locator('#frame-canvas').evaluate((canvas, point) => {
    const context = (canvas as HTMLCanvasElement).getContext('2d')!;
    return Array.from(context.getImageData(point.x, point.y, 1, 1).data);
  }, { x: Math.round(x * renderScale), y: Math.round(y * renderScale) });
}

// Loaded by hand instead of a plain `import { DesignRenderService }` for two measured
// reasons (a probe spec confirms both):
// 1. The service decorates constructor parameters with legacy Nest decorators
//    (`@Optional()` on _fileService/_storageService). Playwright's TypeScript transpile
//    runs in standard-decorator mode, so importing this file normally throws
//    "Decorators cannot be used to decorate parameters" before any module resolution.
//    The transpileModule call below compiles with experimentalDecorators +
//    emitDecoratorMetadata, which NestJS DI metadata requires.
// 2. Its `@postmill-ai/nestjs-libraries/*` imports only exist through the monorepo
//    tsconfig paths (the package has no exports map and the e2e job never builds the
//    backend library), so Node's resolver cannot see them either. The _resolveFilename
//    patch maps them to src/ for the duration of _compile.
let designRenderServiceClass:
  | (new (fontLoader: unknown) => {
      renderPage(doc: unknown, outputIndex?: number, opts?: unknown): Promise<Buffer>;
    })
  | undefined;

function loadDesignRenderService() {
  if (designRenderServiceClass) return designRenderServiceClass;
  const filename = path.join(__dirname, '../../libraries/nestjs-libraries/src/media/design-render/design-render.service.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
    },
  }).outputText;
  const rendererModule = new Module(filename);
  rendererModule.filename = filename;
  rendererModule.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalResolve = Module._resolveFilename;
  const originalLoad = (Module as any)._load;
  // DesignRenderService imports FileService and StorageService only for Nest DI;
  // the static render path never constructs them (the mock calls the constructor
  // with a font loader and no repositories). Loading FileService through
  // Playwright's standard-decorator transform throws on the `@Optional()`
  // constructor parameter added in #638, so hand these modules inert stubs while
  // the service compiles. FileService's real optional-repository behaviour is
  // untouched for the backend.
  const inertStubs: Record<string, unknown> = {
    '@postmill-ai/nestjs-libraries/database/prisma/file/file.service': {
      FileService: class FileServiceStub {},
    },
    '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service': {
      StorageService: class StorageServiceStub {},
    },
  };
  Module._resolveFilename = function (request: string, ...args: any[]) {
    const resolved = request.startsWith('@postmill-ai/nestjs-libraries/')
      ? path.join(__dirname, '../../libraries/nestjs-libraries/src', request.slice('@postmill-ai/nestjs-libraries/'.length))
      : request;
    return originalResolve.call(this, resolved, ...args);
  };
  (Module as any)._load = function (request: string, ...args: any[]) {
    if (request in inertStubs) return inertStubs[request];
    return originalLoad.call(this, request, ...args);
  };
  try {
    rendererModule._compile(output, filename);
  } finally {
    Module._resolveFilename = originalResolve;
    (Module as any)._load = originalLoad;
  }
  designRenderServiceClass = rendererModule.exports.DesignRenderService;
  return designRenderServiceClass;
}

async function renderStaticExportMock(body: {
  doc: any;
  outputIndex?: number;
  pixelRatio?: number;
}) {
  const image = fs.readFileSync(path.join(__dirname, '../fixtures/asymmetric-8x2.png'));
  const imageUrl = `data:image/png;base64,${image.toString('base64')}`;
  const doc = JSON.parse(JSON.stringify(body.doc).replaceAll(ASYMMETRIC_URL, imageUrl));
  const DesignRenderService = loadDesignRenderService();
  const renderer = new DesignRenderService({
    loadCuratedFonts: async () => undefined,
    loadOrgFonts: async () => undefined,
  } as any);
  // POST /media/designs/render takes `pixelRatio` (RenderDesignDto); the dialog
  // asks for 0.25x on its preview and 1x for the exported PNG.
  return renderer.renderPage(doc, body.outputIndex ?? 0, { pixelRatio: body.pixelRatio ?? 1 });
}

async function cropFromRightHandle(
  page: Page,
  outputWidth: number,
  outputHeight: number,
  right: number,
  centerY: number,
  targetX: number
) {
  await fitDesignerCanvas(page);
  const start = await canvasDocumentPoint(page, outputWidth, outputHeight, right, centerY);
  const end = await canvasDocumentPoint(page, outputWidth, outputHeight, targetX, centerY);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 12 });
  await page.mouse.up();
}

interface PixelBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

async function analyzeDownloadedPng(page: Page, png: Buffer) {
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const at = (x: number, y: number) => {
      const index = (y * canvas.width + x) * 4;
      return [pixels[index], pixels[index + 1], pixels[index + 2], pixels[index + 3]];
    };
    const bounds = (predicate: (r: number, g: number, b: number) => boolean) => {
      let minX = canvas.width;
      let minY = canvas.height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const [r, g, b] = at(x, y);
          if (!predicate(r, g, b)) continue;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
        }
      }
      return { minX, minY, maxX, maxY };
    };
    return {
      width: canvas.width,
      height: canvas.height,
      red: bounds((r, g, b) => r > 180 && g < 80 && b < 80),
      green: bounds((r, g, b) => g > 180 && r < 80 && b < 80),
      backgroundTop: at(10, 10),
      backgroundBottom: at(10, canvas.height - 10),
      cropTopLeft: at(110, 60),
      cropTopRight: at(160, 60),
      cropBottomLeft: at(110, 120),
      cropBottomRight: at(160, 120),
    };
  }, png.toString('base64')) as Promise<{
    width: number;
    height: number;
    red: PixelBounds;
    green: PixelBounds;
    backgroundTop: number[];
    backgroundBottom: number[];
    cropTopLeft: number[];
    cropTopRight: number[];
    cropBottomLeft: number[];
    cropBottomRight: number[];
  }>;
}

test.describe('Designer crop and browser export artifacts (mocked local document)', () => {
  test('static crop persists aspect geometry and downloads focal/cropped PNG pixels', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.name = 'Static crop E2E';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    await fitDesignerCanvas(page);
    const imageCenter = await canvasDocumentPoint(page, 400, 300, 150, 100);
    await page.mouse.click(imageCenter.x, imageCenter.y);
    await page.getByRole('button', { name: 'Crop on canvas', exact: true }).click();
    await page.getByRole('combobox', { name: 'Ratio', exact: true }).selectOption('1:1');
    await expect(page.getByTestId('crop-actions')).toBeVisible();
    expect(mocks.doc.outputs[0].children?.[0]?.crop).toBeUndefined();
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByTestId('crop-actions')).toHaveCount(0);
    expect(mocks.doc.outputs[0].children?.[0]?.crop).toBeUndefined();

    await page.getByRole('button', { name: 'Crop on canvas', exact: true }).click();
    await page.getByRole('combobox', { name: 'Ratio', exact: true }).selectOption('free');
    await cropFromRightHandle(page, 400, 300, 300, 100, 200);
    expect(mocks.doc.outputs[0].children?.[0]?.crop).toBeUndefined();
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.crop?.width).toBeCloseTo(2, 0);
    const cropped = mocks.doc.outputs[0].children![0];
    expect(cropped.x).toBeCloseTo(100, 0);
    expect(cropped.y).toBeCloseTo(50, 0);
    expect(cropped.width).toBeCloseTo(100, 0);
    expect(cropped.height).toBeCloseTo(100, 0);
    expect(cropped.crop!.x).toBeCloseTo(3, 0);
    expect(cropped.crop!.y).toBeCloseTo(0, 0);
    expect(cropped.crop!.width).toBeCloseTo(2, 0);
    expect(cropped.crop!.height).toBeCloseTo(2, 0);
    expect(cropped.width! / cropped.height!).toBeCloseTo(cropped.crop!.width / cropped.crop!.height, 8);

    await page.keyboard.press('Control+e');
    await expect(page.getByText('Export Design', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Next: Choose Folder', exact: true }).click();
    await page.getByRole('button', { name: 'Next: Export 1 file', exact: true }).click();
    // Entering the export step requests a 0.25x preview render; drop it so the
    // request asserted after Export can only be the export-scale render.
    mocks.staticRenderRequests.length = 0;
    await page.getByRole('button', { name: 'Export 1 file', exact: true }).click();
    await expect(page.getByText('Exports are saved in Media → Files. Download a copy to your computer:', { exact: true }))
      .toBeVisible({ timeout: 60_000 });

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('link', { name: /\.png$/ }).click();
    const download = await downloadPromise;
    const png = fs.readFileSync((await download.path())!);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const pixels = await analyzeDownloadedPng(page, png);

    expect(pixels.width).toBe(400);
    expect(pixels.height).toBe(300);
    expect(pixels.red.minX).toBe(100);
    expect(pixels.red.minY).toBe(50);
    expect(pixels.red.maxX).toBeGreaterThanOrEqual(130);
    expect(pixels.red.maxX).toBeLessThan(160);
    expect(pixels.red.maxY).toBeGreaterThanOrEqual(80);
    expect(pixels.red.maxY).toBeLessThan(110);
    expect(pixels.green.minX).toBe(100);
    expect(pixels.green.minY).toBeGreaterThanOrEqual(90);
    expect(pixels.green.maxX).toBeGreaterThanOrEqual(130);
    expect(pixels.green.maxX).toBeLessThan(160);
    expect(pixels.green.maxY).toBeGreaterThanOrEqual(130);
    expect(pixels.green.maxY).toBeLessThan(160);
    expect(pixels.backgroundTop[2]).toBeGreaterThan(100);
    expect(pixels.backgroundTop[2]).toBeGreaterThan(pixels.backgroundTop[0]);
    expect(pixels.backgroundTop[2]).toBeGreaterThan(pixels.backgroundTop[1]);
    expect(pixels.backgroundBottom[0]).toBeGreaterThan(100);
    expect(pixels.backgroundBottom[1]).toBeGreaterThan(100);
    expect(pixels.backgroundBottom[0]).toBeGreaterThan(pixels.backgroundBottom[2] + 50);
    expect(pixels.backgroundBottom[1]).toBeGreaterThan(pixels.backgroundBottom[2] + 50);
    expect(pixels.cropTopLeft[0]).toBeGreaterThan(pixels.cropTopLeft[1] + 50);
    expect(pixels.cropTopLeft[0]).toBeGreaterThan(pixels.cropTopLeft[2] + 50);
    expect(pixels.cropTopRight[2]).toBeGreaterThan(pixels.cropTopRight[0] + 50);
    expect(pixels.cropTopRight[2]).toBeGreaterThan(pixels.cropTopRight[1] + 50);
    expect(pixels.cropBottomLeft[1]).toBeGreaterThan(pixels.cropBottomLeft[0] + 50);
    expect(pixels.cropBottomLeft[1]).toBeGreaterThan(pixels.cropBottomLeft[2] + 50);
    expect(pixels.cropBottomRight[0]).toBeGreaterThan(pixels.cropBottomRight[2] + 50);
    expect(pixels.cropBottomRight[1]).toBeGreaterThan(pixels.cropBottomRight[2] + 50);
    // The downloaded PNG must come from the export-scale server render this PR
    // mocks, not from a client-side canvas fallback. The dialog's 0.25x preview
    // was cleared above, so a request recorded now is the one behind the pixels.
    expect(mocks.staticRenderRequests.some(
      (request) => request.format === 'png' && request.pixelRatio === 1,
    )).toBe(true);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('static looks and adjustments persist and export their filtered pixels', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const imageCenter = await canvasDocumentPoint(page, 400, 300, 150, 100);
    await page.mouse.click(imageCenter.x, imageCenter.y);
    await page.getByRole('tab', { name: 'Style', exact: true }).click();

    await page.getByRole('button', { name: 'Mono', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.filters).toEqual(['grayscale']);
    const brightness = page.getByRole('slider', { name: 'Brightness', exact: true });
    await brightness.focus();
    await brightness.press('ArrowRight');
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.filters).toEqual(['grayscale', 'brightness:1.05']);
    await page.getByRole('button', { name: 'Reset all', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.filters).toEqual([]);

    await page.getByRole('button', { name: 'Mono', exact: true }).click();
    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    const reopenedCenter = await canvasDocumentPoint(page, 400, 300, 150, 100);
    await page.mouse.click(reopenedCenter.x, reopenedCenter.y);
    await expect(page.getByRole('button', { name: 'Mono', exact: true })).toHaveAttribute('aria-pressed', 'true');

    await page.keyboard.press('Control+e');
    await page.getByRole('button', { name: 'Next: Choose Folder', exact: true }).click();
    await page.getByRole('button', { name: 'Next: Export 1 file', exact: true }).click();
    // Entering the export step requests a 0.25x preview render; drop it so the
    // request asserted after Export can only be the export-scale render.
    mocks.staticRenderRequests.length = 0;
    await page.getByRole('button', { name: 'Export 1 file', exact: true }).click();
    await expect(page.getByText('Exports are saved in Media → Files. Download a copy to your computer:', { exact: true }))
      .toBeVisible({ timeout: 60_000 });
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('link', { name: /\.png$/ }).click();
    const download = await downloadPromise;
    const png = fs.readFileSync((await download.path())!);
    const pixels = await analyzeDownloadedPng(page, png);
    for (const pixel of [pixels.cropTopLeft, pixels.cropTopRight, pixels.cropBottomLeft, pixels.cropBottomRight]) {
      expect(pixel[0]).toBe(pixel[1]);
      expect(pixel[1]).toBe(pixel[2]);
    }
    // The export must hit the mocked server render route at export scale, so a
    // client-rendered PNG or the dialog's cleared 0.25x preview cannot satisfy it.
    expect(mocks.staticRenderRequests.some(
      (request) => request.format === 'png' && request.pixelRatio === 1,
    )).toBe(true);
    mocks.expectClean();
  });

  test('AI tool cards keep prompts with one Generate request and apply the selected image result', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.directImageTools = true;
    mocks.doc = staticCropDoc();
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const imageCenter = await canvasDocumentPoint(page, 400, 300, 150, 100);
    await page.mouse.click(imageCenter.x, imageCenter.y);
    // KAN-20 moved the image AI tools behind the Inspector's AI Tools tab. Its
    // panel stays mounted but hidden, so the role locators below cannot see
    // Image to Image until the tab is selected.
    await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();

    await page.getByRole('button', { name: 'Image to Image', exact: true }).click();
    const prompt = page.getByRole('textbox', { name: 'Image to Image', exact: true });
    const generate = page.getByRole('button', { name: 'Generate', exact: true });
    await expect(generate).toBeDisabled();
    await prompt.fill('  watercolor sketch  ');
    await generate.click();
    await expect.poll(() => mocks.directImagePosts.length).toBe(1);
    expect(mocks.directImagePosts[0]).toEqual({
      path: '/media/image-to-image',
      body: { imageUrl: ASYMMETRIC_URL, prompt: 'watercolor sketch' },
    });
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.src).toBe(REPLACEMENT_IMAGE_URL);

    await page.getByRole('button', { name: 'Upscale', exact: true }).click();
    await page.getByRole('combobox', { name: 'Upscale', exact: true }).selectOption('4');
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
    await expect.poll(() => mocks.directImagePosts.length).toBe(2);
    expect(mocks.directImagePosts[1]).toEqual({
      path: '/media/upscale',
      body: { imageUrl: REPLACEMENT_IMAGE_URL, scale: 4 },
    });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('video crop UI saves and reloads aspect-correct source and destination geometry', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = videoCropDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);

    await page.getByRole('slider', { name: 'Clip', exact: true }).click();
    await fitDesignerCanvas(page);
    // Pointer events report whole client pixels; at the fitted zoom that can
    // shift a drag by up to one screen pixel in document units.
    const oneScreenPixel = 1 / (await canvasFit(page, 400, 300)).zoom;
    const clipCenter = await canvasDocumentPoint(page, 400, 300, 150, 90);
    await page.mouse.click(clipCenter.x, clipCenter.y);
    await page.getByRole('button', { name: 'Crop on canvas', exact: true }).click();
    await cropFromRightHandle(page, 400, 300, 250, 90, 150);
    await page.keyboard.press('Enter');

    await expect.poll(() => mocks.savedClips()[0]?.crop?.height).toBeCloseTo(360, 0);
    const assertGeometry = () => {
      const clip = mocks.savedClips()[0];
      for (const [actual, expected] of [
        [clip.x, 50],
        [clip.y, 40],
        [clip.width, 100],
        [clip.height, 100],
      ] as const) {
        expect(Math.abs(actual - expected)).toBeLessThanOrEqual(oneScreenPixel);
      }
      expect(clip).toMatchObject({ naturalWidth: 720, naturalHeight: 1280, fitMode: 'cover' });
      expect(clip.crop!.x).toBeCloseTo(0, 0);
      expect(clip.crop!.y).toBeCloseTo(690, 0);
      // Fractional canvas scaling can quantize the half-width drag; allow one
      // screen pixel mapped into source pixels on each axis.
      const cropWidthTolerance = oneScreenPixel * (clip.naturalWidth! / clip.width!);
      const cropHeightTolerance = oneScreenPixel * (clip.naturalHeight! / clip.height!);
      expect(clip.crop!.width).toBeGreaterThan(360 - cropWidthTolerance);
      expect(clip.crop!.width).toBeLessThan(360 + cropWidthTolerance);
      expect(clip.crop!.height).toBeGreaterThan(360 - cropHeightTolerance);
      expect(clip.crop!.height).toBeLessThan(360 + cropHeightTolerance);
      expect(clip.width! / clip.height!).toBeCloseTo(clip.crop!.width / clip.crop!.height, 8);
    };
    assertGeometry();

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(1);
    await expect.poll(() => mocks.dashboardJobReads).toBeGreaterThan(1);
    assertGeometry();
    expect(mocks.doc.version).toBe(9);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer posters and custom fonts (mocked local document)', () => {
  test('custom and current-frame posters survive polling, post-render switching, and Files', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);

    const timeline = page.getByRole('slider', { name: 'Seek timeline', exact: true });
    await timeline.focus();
    await timeline.press('Home');
    for (let index = 0; index < 10; index++) await timeline.press('ArrowRight');
    await expect(timeline).toHaveAttribute('aria-valuenow', '1000');

    await page.keyboard.press('Control+e');
    await page.getByRole('button', { name: 'Next: Choose Folder', exact: true }).click();
    await page.getByRole('button', { name: 'Next: Export 1 file', exact: true }).click();
    await page.getByLabel('Upload custom poster', { exact: true }).setInputFiles(
      path.join(__dirname, '../fixtures/asymmetric-8x2.png'),
    );
    await expect(page.getByRole('img', { name: 'Selected poster', exact: true }))
      .toHaveAttribute('src', CUSTOM_POSTER_URL);
    await page.getByRole('button', { name: 'Use current timeline frame', exact: true }).click();
    await page.getByRole('button', { name: 'Start Render', exact: true }).click();
    await expect(page.getByText('Render Complete', { exact: true })).toBeVisible();

    expect(mocks.renderRequests).toHaveLength(1);
    expect(mocks.renderRequests[0]).toMatchObject({
      posterUrl: CUSTOM_POSTER_URL,
      posterTimeMs: 1000,
    });
    expect(mocks.renderFile.thumbnail).toBe(CUSTOM_POSTER_URL);
    expect(mocks.renderFile.thumbnailTimestamp).toBe(1000);
    expect(mocks.renderFile.metadata.generatedPosterUrl).toBe(GENERATED_POSTER_URL);
    await expect(page.getByRole('img', { name: 'Custom poster', exact: true }))
      .toHaveAttribute('src', CUSTOM_POSTER_URL);

    await page.getByRole('button', { name: 'Use rendered poster', exact: true }).click();
    await expect.poll(() => mocks.renderFile.thumbnail).toBe(GENERATED_POSTER_URL);
    await page.getByLabel('Upload custom poster', { exact: true }).setInputFiles(
      path.join(__dirname, '../fixtures/asymmetric-8x2.png'),
    );
    await expect.poll(() => mocks.renderFile.thumbnail).toBe(CUSTOM_POSTER_URL);
    expect(mocks.fileInformationUpdates).toHaveLength(2);
    expect(mocks.fileInformationUpdates[1]).toMatchObject({
      id: 'file-rendered-e2e',
      thumbnail: CUSTOM_POSTER_URL,
      thumbnailTimestamp: 1000,
    });

    await page.goto('/files', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('img[src*="custom-poster.png"]').first()).toBeVisible();
    await page.getByText('designer-render.mp4', { exact: true }).dblclick();
    await page.getByLabel('Upload custom thumbnail', { exact: true }).setInputFiles(
      path.join(__dirname, '../fixtures/asymmetric-8x2.png'),
    );
    await expect(page.getByText('Thumbnail updated', { exact: true })).toBeVisible();
    expect(mocks.fileInformationUpdates).toHaveLength(3);
    expect(mocks.fileInformationUpdates[2]).toMatchObject({
      id: 'file-rendered-e2e',
      thumbnail: CUSTOM_POSTER_URL,
    });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('two real TTF uploads are sequential, usable, loaded, and persistent across reloads', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);
    await clipOnTrack(page, 'Text').first().click();
    await page.getByRole('button', { name: /^Inter/ }).click();

    await page.getByLabel('Upload font file', { exact: true }).setInputFiles([
      path.join(__dirname, '../../apps/frontend/public/fonts/WendyOne-Regular.ttf'),
      path.join(__dirname, '../../apps/frontend/public/fonts/PlaywriteGBJ-VariableFont_wght.ttf'),
    ]);
    await expect.poll(() => mocks.customFonts.length).toBe(2);
    expect(mocks.fontUploads).toEqual([
      'WendyOne-Regular.ttf',
      'PlaywriteGBJ-VariableFont_wght.ttf',
    ]);

    await page.getByRole('button', { name: /^Wendy One/ }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-1')?.fontFamily)
      .toBe('Wendy One');
    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await clipOnTrack(page, 'Text').first().click();
    await page.getByRole('button', { name: /^Wendy One/ }).click();
    await page.getByRole('button', { name: /^Playwrite GB J/ }).click();
    await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'text-1')?.fontFamily)
      .toBe('Playwrite GB J');
    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });

    expect(mocks.savedClips().find((clip) => clip.id === 'text-1')?.fontFamily).toBe('Playwrite GB J');
    expect(mocks.customFonts.map((font) => font.family)).toEqual(['Wendy One', 'Playwrite GB J']);
    await expect.poll(() => page.evaluate(() =>
      Array.from(document.fonts)
        .filter((face) => /Wendy One|Playwrite GB J/.test(face.family))
        .map((face) => `${face.family.replace(/["']/g, '')}:${face.status}`)
    )).toEqual(expect.arrayContaining(['Wendy One:loaded', 'Playwrite GB J:loaded']));
    expect(mocks.fontUploads).toHaveLength(2);
    mocks.expectClean();
  });
});

const groupingDoc = (): DesignerDocSnapshot => ({
  version: 10,
  mode: 'video',
  outputs: [{
    id: 'grouping-output',
    formatId: 'grouping',
    name: 'Grouping',
    width: 400,
    height: 300,
    durationMs: 4000,
    tracks: [{
      id: 'grouping-shapes',
      type: 'shape',
      clips: [
        { id: 'clip-a', shape: 'rect', fill: '#ff0000', startMs: 0, endMs: 4000, x: 40, y: 40, width: 60, height: 50 },
        { id: 'clip-b', shape: 'rect', fill: '#00ff00', startMs: 0, endMs: 4000, x: 150, y: 40, width: 60, height: 50 },
        { id: 'clip-c', shape: 'rect', fill: '#0000ff', startMs: 0, endMs: 4000, x: 40, y: 160, width: 60, height: 50 },
      ],
    }],
  }],
});

async function dragDocumentPoints(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number }
) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 12 });
  await page.mouse.up();
}

test.describe('Designer video canvas movement and grouping (mocked local document)', () => {
  test('real pointer drag, shift/marquee selection, group move, reload, and one-step undo', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = groupingDoc();
    mocks.name = 'Video grouping E2E';
    await mocks.install(page);
    await openDesigner(page, mocks);
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(3);
    await fitDesignerCanvas(page);

    const point = (x: number, y: number) => canvasDocumentPoint(page, 400, 300, x, y);
    const clip = (id: string) => mocks.savedClips().find((item) => item.id === id)!;
    // Pointer events report whole client pixels. At the fitted zoom one client
    // pixel can be more than half a document unit, so pointer-driven positions
    // allow one screen pixel of truncation. Keyboard moves stay sub-pixel.
    const pointerTolerance = 1 / (await canvasFit(page, 400, 300)).zoom;
    const expectPosition = async (id: string, x: number, y: number, tolerance = 0.5) => {
      await expect.poll(() => Math.abs(clip(id).x - x)).toBeLessThanOrEqual(tolerance);
      await expect.poll(() => Math.abs(clip(id).y - y)).toBeLessThanOrEqual(tolerance);
    };
    const expectPositionAfterPointer = async (id: string, x: number, y: number) =>
      expectPosition(id, x, y, pointerTolerance + 0.5);
    const clickPoint = async (x: number, y: number) => {
      const target = await point(x, y);
      await page.mouse.click(target.x, target.y);
    };

    await dragDocumentPoints(page, await point(70, 65), await point(100, 85));
    await expectPositionAfterPointer('clip-a', 70, 60);
    await page.keyboard.press('Control+z');
    await expectPosition('clip-a', 40, 40);
    await expectPosition('clip-b', 150, 40);

    await clickPoint(370, 260);
    await clickPoint(70, 65);
    await page.keyboard.down('Shift');
    await clickPoint(180, 65);
    await page.keyboard.up('Shift');
    await page.keyboard.press('Control+g');
    await expect.poll(() => clip('clip-a').groupId).toBeTruthy();
    expect(clip('clip-b').groupId).toBe(clip('clip-a').groupId);
    expect(clip('clip-c').groupId).toBeUndefined();

    await dragDocumentPoints(page, await point(70, 65), await point(100, 85));
    await expectPositionAfterPointer('clip-a', 70, 60);
    await expectPositionAfterPointer('clip-b', 180, 60);
    await expectPosition('clip-c', 40, 160);
    await page.keyboard.press('Control+z');
    await expectPosition('clip-a', 40, 40);
    await expectPosition('clip-b', 150, 40);
    await page.keyboard.press('Control+Shift+z');
    await expectPositionAfterPointer('clip-a', 70, 60);
    await expectPositionAfterPointer('clip-b', 180, 60);

    await saveDesign(page);
    const savedGroupId = clip('clip-a').groupId;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(3);
    await expect.poll(() => mocks.dashboardJobReads).toBeGreaterThan(1);
    await expectPositionAfterPointer('clip-a', 70, 60);
    await expectPositionAfterPointer('clip-b', 180, 60);
    expect(clip('clip-a').groupId).toBe(savedGroupId);
    expect(clip('clip-b').groupId).toBe(savedGroupId);

    await fitDesignerCanvas(page);
    await clickPoint(100, 85);
    await page.keyboard.press('Control+Shift+g');
    await expect.poll(() => clip('clip-a').groupId).toBeUndefined();
    expect(clip('clip-b').groupId).toBeUndefined();

    await clickPoint(370, 260);
    await dragDocumentPoints(page, await point(5, 5), await point(270, 125));
    await page.keyboard.press('Control+g');
    await expect.poll(() => clip('clip-a').groupId).toBeTruthy();
    expect(clip('clip-b').groupId).toBe(clip('clip-a').groupId);
    expect(clip('clip-c').groupId).toBeUndefined();

    await dragDocumentPoints(page, await point(100, 85), await point(110, 90));
    await expectPositionAfterPointer('clip-a', 80, 65);
    await expectPositionAfterPointer('clip-b', 190, 65);
    await expectPosition('clip-c', 40, 160);
    await page.keyboard.press('Control+z');
    await expectPositionAfterPointer('clip-a', 70, 60);
    await expectPositionAfterPointer('clip-b', 180, 60);

    const beforeArrow = { a: clip('clip-a').x, b: clip('clip-b').x };
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => clip('clip-a').x).toBeCloseTo(beforeArrow.a + 1, 6);
    await expect.poll(() => clip('clip-b').x).toBeCloseTo(beforeArrow.b + 1, 6);
    await page.keyboard.press('Control+z');
    await expect.poll(() => clip('clip-a').x).toBeCloseTo(beforeArrow.a, 6);
    await expect.poll(() => clip('clip-b').x).toBeCloseTo(beforeArrow.b, 6);
    await page.keyboard.press('Delete');
    await expect.poll(() => mocks.savedClips().map((item) => item.id)).toEqual(['clip-c']);
    await page.keyboard.press('Control+z');
    await expect.poll(() => mocks.savedClips().map((item) => item.id).sort()).toEqual(['clip-a', 'clip-b', 'clip-c']);
    await expectPositionAfterPointer('clip-a', 70, 60);
    await expectPositionAfterPointer('clip-b', 180, 60);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

async function touchDragDocumentPoints(
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
  holdMs = 0
) {
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: start.x, y: start.y }],
  });
  for (let step = 1; step <= 8; step++) {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{
        x: start.x + (end.x - start.x) * step / 8,
        y: start.y + (end.y - start.y) * step / 8,
      }],
    });
  }
  if (holdMs) await page.waitForTimeout(holdMs);
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await session.detach();
}

async function selectMobileTool(page: Page, name: string) {
  await page.getByRole('button', { name: 'Tools', exact: true }).click();
  const sheet = page.getByRole('region', { name: 'Tools', exact: true });
  await expect(sheet).toBeVisible();
  // KAN-22 groups tools, but the rail remembers one visible tool per group and
  // these journeys use each group's default tool, so it is shown directly.
  const toolButton = sheet.getByRole('button', { name, exact: true });
  await toolButton.click();
  await expect(toolButton).toHaveAttribute('aria-pressed', 'true');
  // Focus is on the tool button, so nothing modal owns Escape; the Designer's
  // sheet handler closes the tool picker before the immersive surface exits.
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
}

test.describe('Designer mobile touch editing (mocked local document)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('draws and taps shapes, moves text by its full box, edits, saves, and reloads', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].children = [{
      id: 'mobile-text',
      type: 'text',
      text: 'Move me',
      x: 40,
      y: 40,
      width: 200,
      height: 80,
      fontFamily: 'Arial',
      fontSize: 32,
      fontWeight: 400,
      fill: '#ffffff',
    }];
    mocks.name = 'Mobile touch E2E';
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    const point = (x: number, y: number) => canvasDocumentPoint(page, 400, 300, x, y);

    await selectMobileTool(page, 'Rectangle');
    await touchDragDocumentPoints(page, await point(250, 150), await point(350, 250));
    await expect.poll(() => mocks.doc.outputs[0].children?.filter((item) => item.type === 'shape').length).toBe(1);

    const tap = await point(100, 200);
    await page.touchscreen.tap(tap.x, tap.y);
    await expect.poll(() => mocks.doc.outputs[0].children?.filter((item) => item.type === 'shape').length).toBe(2);

    await selectMobileTool(page, 'Move');
    await touchDragDocumentPoints(page, await point(225, 105), await point(285, 165));
    await expect.poll(() => mocks.doc.outputs[0].children?.find((item) => item.id === 'mobile-text')?.x).toBeGreaterThan(40);
    const moved = mocks.doc.outputs[0].children!.find((item) => item.id === 'mobile-text')!;
    expect(moved.y).toBeGreaterThan(40);

    const editPoint = await point(moved.x! + 100, moved.y! + 40);
    await page.touchscreen.tap(editPoint.x, editPoint.y);
    await page.touchscreen.tap(editPoint.x, editPoint.y);
    const editor = page.locator('[data-text-editor-id="mobile-text"]');
    await expect(editor).toBeVisible();
    await editor.fill('Mobile edited');
    await selectMobileTool(page, 'Move');
    await expect.poll(() => mocks.doc.outputs[0].children?.find((item) => item.id === 'mobile-text')?.text).toBe('Mobile edited');

    await page.keyboard.press('Control+s');
    await expect.poll(() => mocks.designWrites).toBeGreaterThan(0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.doc.outputs[0].children?.filter((item) => item.type === 'shape')).toHaveLength(2);
    expect(mocks.doc.outputs[0].children?.find((item) => item.id === 'mobile-text')).toMatchObject({
      text: 'Mobile edited',
      x: moved.x,
      y: moved.y,
    });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('keeps compact track and selected-clip controls usable beside mobile sheets', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = manyTracksDoc();
    mocks.name = 'Mobile timeline workspace E2E';
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await expect(page.getByRole('slider', { name: 'Clip', exact: true })).toHaveCount(7);
    await page.getByRole('button', { name: 'Compact tracks', exact: true }).click();
    await expect(timelineTrackRow(page, 'Text main')).toHaveAttribute('style', /height: 38px/);
    await expect(page.getByRole('separator', { name: 'Resize timeline', exact: true })).toBeHidden();

    await timelineTrackRow(page, 'Image main').getByRole('slider', { name: 'Clip', exact: true }).click();
    await page.getByRole('button', { name: 'Collapse track: Image main', exact: true }).click();
    const duration = page.getByRole('toolbar', { name: 'Video timeline', exact: true })
      .getByRole('spinbutton', { name: 'Duration (s)', exact: true });
    await expect(duration).toBeVisible();
    await duration.fill('1.5');
    await duration.press('Enter');
    await expect.poll(() => {
      const clip = mocks.doc.outputs[0].tracks[0].clips[0];
      return clip.endMs - clip.startMs;
    }).toBe(1500);

    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    const inspector = page.getByRole('region', { name: 'Inspector', exact: true });
    await inspector.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    await inspector.getByRole('button', { name: 'Half', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[32dvh\]/);
    await inspector.getByRole('button', { name: 'Collapse panel', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Compact tracks', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Collapse timeline', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Expand timeline', exact: true })).toBeVisible();

    expect(mocks.generatePosts).toHaveLength(0);
    expect(mocks.renderRequests).toHaveLength(0);
    mocks.expectClean();
  });

  test('uses mobile quick actions, bottom tools, Inspector, and a collapsible timeline', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = blankDoc();
    mocks.name = 'Mobile workspace E2E';
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);

    await expect(page.getByRole('toolbar', { name: 'Designer quick actions', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Collapse timeline', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Collapse timeline', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Expand timeline', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    const toolsDialog = page.getByRole('region', { name: 'Tools', exact: true });
    await toolsDialog.getByRole('button', { name: 'Horizontal Type', exact: true }).click();
    await toolsDialog.getByRole('button', { name: 'Rectangle', exact: true }).click();
    await expect(toolsDialog.getByRole('button', { name: 'Rectangle', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await toolsDialog.getByLabel('Radius', { exact: true }).fill('18');
    await expect(toolsDialog.getByLabel('Radius', { exact: true })).toHaveValue('18');
    // The Radius input still owns focus, so Escape would leave this sheet open
    // (typing surfaces own Escape); use the sheet's own close control.
    await toolsDialog.getByRole('button', { name: 'Collapse panel', exact: true }).click();
    await expect(toolsDialog).toBeHidden();
    const point = await canvasDocumentPoint(page, 1080, 1920, 540, 960);
    await page.touchscreen.tap(point.x, point.y);
    await expect.poll(() => mocks.savedClips().length).toBe(1);
    expect(mocks.savedClips()[0].borderRadius).toBe(18);
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await page.getByRole('slider', { name: 'Clip', exact: true }).click();
    const quickActions = page.getByRole('toolbar', { name: 'Designer quick actions', exact: true });
    await quickActions.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.poll(() => mocks.savedClips().length).toBe(2);
    await quickActions.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.poll(() => mocks.savedClips().length).toBe(1);

    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(page.getByText('Inspector', { exact: true }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => mocks.designWrites).toBeGreaterThan(0);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('applies Brand styles and inserts a logo in a video design', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = blankDoc();
    mocks.name = 'Mobile Brand E2E';
    mocks.brand = {
      id: 'brand-e2e',
      name: 'E2E Brand',
      palette: ['#123456'],
      fontFamilies: ['Georgia'],
      logoFileIds: ['replacement-image-file'],
      isDefault: true,
    };
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);

    await selectMobileTool(page, 'Horizontal Type');
    const point = await canvasDocumentPoint(page, 1080, 1920, 540, 960);
    await page.touchscreen.tap(point.x, point.y);
    await expect.poll(() => mocks.savedClips().length).toBe(1);
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await page.getByRole('slider', { name: 'Clip', exact: true }).click();

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('region', { name: 'Tools', exact: true }).getByRole('button', { name: 'Brand', exact: true }).click();
    await page.getByRole('button', { name: '#123456', exact: true }).click();
    await expect.poll(() => mocks.savedClips()[0]?.fill).toBe('#123456');
    await page.getByRole('button', { name: 'Georgia', exact: true }).click();
    await expect.poll(() => mocks.savedClips()[0]?.fontFamily).toBe('Georgia');

    await page.getByRole('button', { name: 'replacement-image.png', exact: true }).click();
    await expect.poll(() => mocks.savedClips().length).toBe(2);
    expect(mocks.savedClips()[1]).toMatchObject({
      fileId: 'replacement-image-file',
      src: REPLACEMENT_IMAGE_URL,
      mediaType: 'image',
    });
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('generates and applies AI copy and design suggestions', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = blankDoc();
    mocks.name = 'Mobile AI assistant E2E';
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);

    await selectMobileTool(page, 'Horizontal Type');
    const point = await canvasDocumentPoint(page, 1080, 1920, 540, 960);
    await page.touchscreen.tap(point.x, point.y);
    await expect.poll(() => mocks.savedClips().length).toBe(1);
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await page.getByRole('slider', { name: 'Clip', exact: true }).click();
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();

    await page.getByRole('textbox', { name: 'Design brief', exact: true }).fill('Holiday sale');
    await page.getByRole('button', { name: 'Generate copy', exact: true }).click();
    await page.getByRole('button', { name: 'Apply text', exact: true }).first().click();
    await expect.poll(() => mocks.savedClips()[0]?.text).toBe('AI holiday headline');
    expect(mocks.assistantCopyPosts).toHaveLength(1);
    expect(mocks.assistantCopyPosts[0]).toContain('Holiday sale');
    expect(mocks.assistantCopyPosts[0]).not.toContain('/uploads/');

    await page.getByRole('button', { name: 'Smart suggestions', exact: true }).click();
    await page.getByRole('button', { name: 'Apply style', exact: true }).click();
    await expect.poll(() => mocks.savedClips()[0]?.fontFamily).toBe('Georgia');
    expect(mocks.savedClips()[0]?.fill).toBe('#123456');
    expect(mocks.assistantSuggestionPosts).toHaveLength(1);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer stock vectors and repeated output dimensions', () => {
  test('adds the same preset twice with unique names that survive save and reload', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].formatId = 'ig-post';
    mocks.doc.outputs[0].name = 'Instagram Post';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    for (let index = 0; index < 2; index++) {
      await page.getByRole('button', { name: 'Add format', exact: true }).click();
      const checkbox = page.getByRole('checkbox', { name: /Instagram Post/ });
      expect((await checkbox.isDisabled()).valueOf()).toBe(false);
      await checkbox.click();
      await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
    }

    await expect.poll(() => mocks.doc.outputs.length).toBe(3);
    expect(mocks.doc.outputs.map((output) => output.formatId)).toEqual(['ig-post', 'ig-post', 'ig-post']);
    expect(mocks.doc.outputs.map((output) => output.name)).toEqual([
      'Instagram Post', 'Instagram Post 2', 'Instagram Post 3',
    ]);
    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Instagram Post 3', { exact: true })).toBeVisible();
    expect(mocks.doc.outputs).toHaveLength(3);
    mocks.expectClean();
  });

  test('imports an SVG vector to an owned PNG before inserting it', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    await page.getByRole('menuitem', { name: 'Insert', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Vector…', exact: true }).click();
    await page.getByRole('button', { name: 'QA outline vector', exact: true }).click();

    await expect.poll(() => mocks.doc.outputs[0].children?.some(
      (element) => element.fileId === 'vector-file-1' && element.src === IMPORTED_VECTOR_URL
    )).toBe(true);
    expect(mocks.doc.outputs[0].children?.some(
      (element) => element.src === STOCK_VECTOR_URL
    )).toBe(false);
    mocks.expectClean();
  });

  test('recolors an outline stock icon on the canvas', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].background = '#ffffff';
    delete mocks.doc.outputs[0].bg;
    mocks.doc.outputs[0].children = [];
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    await page.getByRole('menuitem', { name: 'Insert', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Stock Icon…', exact: true }).click();
    await page.getByRole('button', { name: 'QA outline icon', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.type).toBe('icon');
    const before = await canvasFingerprint(page);

    // Icon fill now lives on the Inspector Style tab (Layout is the default).
    await page.getByRole('tab', { name: 'Style', exact: true }).click();
    await page.getByRole('button', { name: '#2B5CD3', exact: true }).click();
    await page.getByRole('textbox', { name: 'Hex color', exact: true }).fill('#123456');
    await page.getByRole('textbox', { name: 'Hex color', exact: true }).press('Enter');
    await expect.poll(() => mocks.doc.outputs[0].children?.[0]?.fill).toBe('#123456');
    expect(await canvasFingerprint(page)).not.toBe(before);
    mocks.expectClean();
  });
});

test.describe('Designer mobile workspace', () => {
  test.use({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true });

  test('moves a clip across tracks, trims it, and enters exact timing with one undo', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    const clip = page.getByRole('slider', { name: 'Clip', exact: true }).first();
    await clip.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const box = await clip.boundingBox();
    expect(box).not.toBeNull();
    const grabX = box!.x + box!.width / 2;
    await touchDragDocumentPoints(
      page,
      { x: grabX, y: box!.y + box!.height / 2 },
      { x: grabX + 50, y: box!.y + box!.height / 2 + 40 }
    );
    await expect.poll(() => mocks.doc.outputs[0].tracks[1].clips[0]?.startMs).toBeGreaterThan(0);
    const moved = mocks.doc.outputs[0].tracks[1].clips[0];
    const movedDuration = moved.endMs - moved.startMs;

    const endHandle = page.getByRole('slider', { name: 'Trim clip end', exact: true }).first();
    await endHandle.scrollIntoViewIfNeeded();
    const endBox = await endHandle.boundingBox();
    expect(endBox).not.toBeNull();
    await touchDragDocumentPoints(
      page,
      { x: endBox!.x + endBox!.width / 2, y: endBox!.y + endBox!.height / 2 },
      { x: endBox!.x + endBox!.width / 2 - 12, y: endBox!.y + endBox!.height / 2 }
    );
    await expect.poll(() => {
      const current = mocks.doc.outputs[0].tracks[1].clips[0];
      return current.endMs - current.startMs;
    }).toBeLessThan(movedDuration);
    const trimmedDuration = (() => {
      const current = mocks.doc.outputs[0].tracks[1].clips[0];
      return current.endMs - current.startMs;
    })();

    const duration = page.getByRole('toolbar', { name: 'Video timeline', exact: true })
      .getByRole('spinbutton', { name: 'Duration (s)', exact: true });
    await duration.fill('1.5');
    await duration.press('Enter');
    await expect.poll(() => {
      const current = mocks.doc.outputs[0].tracks[1].clips[0];
      return current.endMs - current.startMs;
    }).toBe(1500);
    expect(mocks.doc.outputs[0].durationMs).toBe(12000);

    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Inspector', exact: true })
      .getByRole('spinbutton', { name: 'Duration (s)', exact: true })).toHaveValue('1.5');
    await page.getByRole('toolbar', { name: 'Designer quick actions', exact: true })
      .getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => {
      const current = mocks.doc.outputs[0].tracks[1].clips[0];
      return current.endMs - current.startMs;
    }).toBe(trimmedDuration);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('auto-scrolls clip timing with a held pointer but not a stationary long-press', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    const clip = page.getByRole('slider', { name: 'Clip', exact: true }).first();
    await clip.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const box = await clip.boundingBox();
    expect(box).not.toBeNull();
    const scroller = page.getByRole('toolbar', { name: 'Video timeline', exact: true })
      .locator('.overflow-auto').first();
    const scrollRect = await scroller.boundingBox();
    expect(scrollRect).not.toBeNull();
    await touchDragDocumentPoints(
      page,
      { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
      { x: scrollRect!.x + scrollRect!.width - 4, y: box!.y + box!.height / 2 },
      1200
    );
    await expect.poll(() => mocks.doc.outputs[0].tracks[0].clips[0].startMs).toBeGreaterThan(1000);
    await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);

    const beforeLongPress = await scroller.evaluate((element) => element.scrollLeft);
    const longPressClip = page.getByRole('slider', { name: 'Clip', exact: true }).first();
    const longPressBox = await longPressClip.boundingBox();
    expect(longPressBox).not.toBeNull();
    await touchDragDocumentPoints(
      page,
      { x: longPressBox!.x + longPressBox!.width / 2, y: longPressBox!.y + longPressBox!.height / 2 },
      { x: longPressBox!.x + longPressBox!.width / 2, y: longPressBox!.y + longPressBox!.height / 2 },
      650
    );
    expect(await scroller.evaluate((element) => element.scrollLeft)).toBe(beforeLongPress);
    await page.keyboard.press('Escape');
    mocks.expectClean();
  });

  test('renames, fits the timeline, and keeps canvas-visible sheets with snap states', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = blankDoc();
    mocks.name = 'Mobile before rename';
    mocks.brand = {
      id: 'brand-e2e', name: 'E2E Brand', palette: ['#123456'],
      fontFamilies: ['Georgia'], logoFileIds: ['replacement-image-file'], isDefault: true,
    };
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('textbox', { name: 'Design name', exact: true }).fill('Mobile renamed E2E');
    await expect.poll(() => mocks.name).toBe('Mobile renamed E2E');

    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    const canvasSheet = page.getByRole('region', { name: 'Canvas', exact: true });
    const designCanvas = page.getByRole('application', { name: 'Design canvas', exact: true });
    await expect(canvasSheet).toHaveClass(/h-\[32dvh\]/);
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    await expect.poll(() => canvasSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(viewportHeight * 0.32, 0);
    await expect(canvasSheet.getByRole('button', { name: 'Expand', exact: true })).toBeInViewport();
    await expect(designCanvas).toBeVisible();
    const halfCanvasHeight = (await designCanvas.boundingBox())!.height;
    const halfSheetHeight = await canvasSheet.evaluate((element) => element.getBoundingClientRect().height);
    // Overlay contract: the canvas keeps the viewport height and the half
    // sheet overlays it, leaving a visible canvas strip above the sheet.
    expect(halfCanvasHeight).toBeGreaterThanOrEqual(viewportHeight * 0.8);
    expect(viewportHeight - halfSheetHeight).toBeGreaterThanOrEqual(100);

    await canvasSheet.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(canvasSheet).toHaveClass(/h-\[65dvh\]/);
    await expect.poll(() => canvasSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(viewportHeight * 0.65, 0);
    const expandedHeight = await canvasSheet.evaluate((element) => element.getBoundingClientRect().height);
    await expect(designCanvas).toBeVisible();
    const expandedCanvasHeight = (await designCanvas.boundingBox())!.height;
    expect(expandedCanvasHeight).toBeGreaterThanOrEqual(viewportHeight * 0.8);
    expect(viewportHeight - expandedHeight).toBeGreaterThanOrEqual(100);

    const resizeHandle = canvasSheet.getByRole('button', { name: 'Resize Canvas panel', exact: true });
    await resizeHandle.focus();
    await resizeHandle.press('ArrowDown');
    await expect(canvasSheet).toHaveClass(/h-\[32dvh\]/);
    const halfHeight = await canvasSheet.evaluate((element) => element.getBoundingClientRect().height);
    expect(expandedHeight).toBeGreaterThan(halfHeight * 1.5);
    await resizeHandle.press('ArrowUp');
    await expect.poll(() => canvasSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(expandedHeight, 0);
    const handleBox = await resizeHandle.boundingBox();
    expect(handleBox).not.toBeNull();
    await touchDragDocumentPoints(
      page,
      { x: handleBox!.x + handleBox!.width / 2, y: handleBox!.y + handleBox!.height / 2 },
      { x: handleBox!.x + handleBox!.width / 2, y: handleBox!.y + handleBox!.height / 2 + 60 }
    );
    await expect.poll(() => canvasSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(halfHeight, 0);
    await canvasSheet.getByRole('button', { name: 'Collapse panel', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    const toolsSheet = page.getByRole('region', { name: 'Tools', exact: true });
    await toolsSheet.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(toolsSheet).toHaveClass(/h-\[65dvh\]/);
    await toolsSheet.getByRole('button', { name: 'Collapse panel', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Tools', exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('region', { name: 'Tools', exact: true })
      .getByRole('button', { name: 'Brand', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Brand', exact: true })).toBeVisible();
    const brandSheet = page.getByRole('region', { name: 'Brand', exact: true });
    await expect.poll(() => brandSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(viewportHeight * 0.32, 0);
    expect((await designCanvas.boundingBox())!.height).toBeGreaterThan(100);
    const brandContent = brandSheet.locator(':scope > div').last();
    expect(await brandContent.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
      await brandContent.evaluate((element) => element.clientHeight)
    );
    await brandContent.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => brandContent.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(brandSheet.getByRole('button', { name: 'Resize Brand panel', exact: true })).toBeVisible();
    await brandSheet.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect.poll(() => brandSheet.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(viewportHeight * 0.65, 0);
    const brandExpandedHeight = await brandSheet.evaluate((element) => element.getBoundingClientRect().height);
    expect((await designCanvas.boundingBox())!.height).toBeGreaterThanOrEqual(viewportHeight * 0.8);
    expect(viewportHeight - brandExpandedHeight).toBeGreaterThanOrEqual(100);
    await brandSheet.getByRole('button', { name: 'Collapse panel', exact: true }).click();

    await page.getByRole('button', { name: 'Zoom to fit', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Collapse timeline', exact: true })).toBeVisible();
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });

  test('keeps a selected long Inspector expanded across workspace and timeline changes', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    mocks.name = 'Mobile selected Inspector E2E';
    mocks.brand = {
      id: 'brand-e2e', name: 'E2E Brand', palette: ['#123456'],
      fontFamilies: ['Georgia'], logoFileIds: ['replacement-image-file'], isDefault: true,
    };
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await clipOnTrack(page, 'Video 1').click();
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    const inspector = page.getByRole('region', { name: 'Inspector', exact: true });
    await inspector.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    await expect.poll(() => inspector.evaluate((element) => element.getBoundingClientRect().height))
      .toBeCloseTo(viewportHeight * 0.65, 0);
    const inspectorHeight = await inspector.evaluate((element) => element.getBoundingClientRect().height);
    const designCanvas = page.getByRole('application', { name: 'Design canvas', exact: true });
    await expect(designCanvas).toBeVisible();
    await expect.poll(async () => (await designCanvas.boundingBox())!.height)
      .toBeGreaterThanOrEqual(viewportHeight * 0.8);
    expect(viewportHeight - inspectorHeight).toBeGreaterThanOrEqual(100);

    const inspectorContent = inspector.locator(':scope > div').last();
    expect(await inspectorContent.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
      await inspectorContent.evaluate((element) => element.clientHeight)
    );
    await inspectorContent.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => inspectorContent.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(inspector.getByRole('button', { name: 'Resize Inspector panel', exact: true })).toBeVisible();

    await clipOnTrack(page, 'Text').click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    await page.getByRole('menuitem', { name: 'More menus', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Layers', exact: true }).click();
    const layers = page.getByRole('region', { name: 'Layers', exact: true });
    await expect(layers).toBeVisible();
    // Sheets are exclusive on mobile: opening Layers dismisses the Inspector.
    await expect(inspector).toHaveCount(0);
    await layers.getByRole('button', { name: 'Collapse panel', exact: true }).click();

    await page.getByRole('button', { name: 'Tools', exact: true }).click();
    await page.getByRole('region', { name: 'Tools', exact: true })
      .getByRole('button', { name: 'Brand', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Brand', exact: true })).toBeVisible();
    await page.getByRole('region', { name: 'Brand', exact: true })
      .getByRole('button', { name: 'Collapse panel', exact: true }).click();
    await page.getByRole('button', { name: 'Inspector', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    await expect(inspector.getByRole('spinbutton', { name: 'Duration (s)', exact: true })).toHaveValue('8');

    await page.getByRole('button', { name: 'Collapse timeline', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    await page.getByRole('button', { name: 'Expand timeline', exact: true }).click();
    await expect(inspector).toHaveClass(/h-\[65dvh\]/);
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer desktop Brand rail', () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test('opens the existing Brand panel directly from the tool rail', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = blankDoc();
    mocks.brand = {
      id: 'brand-e2e', name: 'E2E Brand', palette: ['#123456'],
      fontFamilies: ['Georgia'], logoFileIds: ['replacement-image-file'], isDefault: true,
    };
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });

    await page.getByRole('button', { name: 'Brand', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Brand', exact: true });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: '#123456', exact: true })).toBeVisible();
    // Brand is now a docked workspace tab, closed by its Hide panel control.
    await panel.getByRole('button', { name: 'Hide panel', exact: true }).click();
    await expect(panel).toBeHidden();
    expect(mocks.generatePosts).toHaveLength(0);
    mocks.expectClean();
  });
});

test.describe('Designer KAN-51 and format workflows', () => {
  test('generates aligned editable product scenes for multiple formats and persists them', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.directImageTools = true;
    mocks.doc = staticCropDoc();
    const product = mocks.doc.outputs[0].children![0];
    Object.assign(product, {
      src: CUTOUT_SOURCE_URL, x: 40, y: 40, width: 200, height: 100, rotation: 0,
      fitMode: 'fill', focalPoint: undefined,
    });
    mocks.doc.outputs[0].children = [
      { ...product, id: 'old-background', src: ASYMMETRIC_URL, x: 0, y: 0, width: 400, height: 300 },
      {
        id: 'headline', type: 'text', text: 'Visible headline', x: 40, y: 180,
        width: 300, height: 60, rotation: 0, opacity: 1, locked: false, hidden: false,
        fontSize: 32, fontFamily: 'Inter', fill: '#ffffff',
      },
      product,
    ];
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    await page.getByRole('checkbox', { name: /Instagram Story 1080×1920/ }).click();
    await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs.length).toBe(2);
    const sourceId = mocks.doc.outputs[0].id!;
    const sourceName = mocks.doc.outputs[0].name!;
    await page.locator(`[data-format-select="${sourceId}"]`).click();
    await fitDesignerCanvas(page);
    const center = await canvasDocumentPoint(page, 400, 300, 140, 90);
    await page.mouse.click(center.x, center.y);
    await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();

    const generateForBoth = async () => {
      const create = page.getByRole('button', { name: 'Create product scene…', exact: true });
      if (!await create.isVisible()) {
        await page.getByRole('button', { name: 'Generate Background', exact: true }).click();
      }
      await create.click();
      await page.getByRole('checkbox', { name: /Instagram Story/ }).click();
      await page.getByRole('button', { name: 'Generate 6 backgrounds', exact: true }).click();
      const sourcePreviews = page.getByRole('group', { name: `${sourceName} previews`, exact: true });
      const storyPreviews = page.getByRole('group', { name: 'Instagram Story previews', exact: true });
      await expect(storyPreviews.getByAltText('Background variation 3', { exact: true })).toBeVisible({ timeout: 60_000 });
      await sourcePreviews.getByAltText('Background variation 2', { exact: true }).click();
      await storyPreviews.getByAltText('Background variation 2', { exact: true }).click();
      await page.getByRole('button', { name: 'Apply result', exact: true }).click();
      await expect.poll(() => mocks.doc.outputs.every((output) => output.children?.length === 4)).toBe(true);
    };

    await generateForBoth();
    expect(mocks.backgroundRemovalPosts).toHaveLength(1);
    expect(mocks.directImagePosts.filter((post) => post.path === '/media/inpaint')).toHaveLength(6);
    expect(mocks.doc.outputs[0].children!.map((element) => element.id)).toEqual([
      'old-background', mocks.doc.outputs[0].children![1].id, 'headline', 'static-image',
    ]);
    const firstBackgrounds: string[] = [];
    for (const output of mocks.doc.outputs) {
      const background = output.children!.find((element) => element.name === 'AI product background')!;
      const sceneProduct = output.children!.find((element) => element.id === background.productSceneProductId)!;
      firstBackgrounds.push(background.src!);
      expect(background).toMatchObject({
        width: output.width, height: output.height,
        naturalWidth: output.width, naturalHeight: output.height,
        fitMode: 'cover',
      });
      expect(sceneProduct.maskSrc).toContain('/mock-masks/');
      const png = PNG.sync.read(mocks.productSceneUploads.get(background.src!)!);
      const mask = PNG.sync.read(mocks.maskUploads.get(sceneProduct.maskSrc!)!);
      expect([png.width, png.height]).toEqual([output.width, output.height]);
      const localX = Math.floor(sceneProduct.width! / 4);
      const localY = Math.floor(sceneProduct.height! / 2);
      expect(Array.from(mask.data.slice((localY * mask.width + localX) * 4, (localY * mask.width + localX) * 4 + 4)))
        .toEqual([255, 255, 255, 255]);
      const insideX = Math.floor(sceneProduct.x! + localX);
      const insideY = Math.floor(sceneProduct.y! + localY);
      const outsideX = Math.max(0, Math.floor(sceneProduct.x!) - 10);
      const outsideY = Math.max(0, Math.floor(sceneProduct.y! + sceneProduct.height! / 2));
      expect(png.data[(insideY * png.width + insideX) * 4 + 3]).toBe(0);
      expect(png.data[(outsideY * png.width + outsideX) * 4 + 3]).toBe(255);
    }
    expect(new Set(firstBackgrounds).size).toBe(2);
    expect(new Set(mocks.doc.outputs.map((output) =>
      output.children!.find((element) => element.productSceneId && element.type === 'image' && element.name !== 'AI product background')?.maskSrc
    )).size).toBe(2);

    await generateForBoth();
    expect(mocks.doc.outputs.every((output) => output.children?.length === 4)).toBe(true);
    expect(mocks.directImagePosts.filter((post) => post.path === '/media/inpaint')).toHaveLength(12);
    await expect.poll(() => mocks.doc.outputs.map((output) =>
      output.children!.find((element) => element.name === 'AI product background')?.src
    )).not.toEqual(firstBackgrounds);
    await expect(page.getByRole('dialog', { name: 'Generate Background', exact: true })).toBeHidden();
    await page.getByRole('application', { name: 'Design canvas', exact: true }).focus();
    await page.keyboard.press('Control+z');
    await expect.poll(() => mocks.doc.outputs.map((output) =>
      output.children!.find((element) => element.name === 'AI product background')?.src
    )).toEqual(firstBackgrounds);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.doc.outputs.every((output) => output.children?.length === 4)).toBe(true);
    expect(mocks.doc.outputs.map((output) =>
      output.children!.find((element) => element.name === 'AI product background')?.src
    )).toEqual(firstBackgrounds);
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    await expect(page.getByText("Generated backgrounds are copied as-is. Regenerate each new format's product scene to align its cutout.", { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    mocks.expectClean();
  });

  test('Select all creates every compatible channel format', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].formatId = 'ig-post';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select all', exact: true }).click();
    const add = page.getByRole('button', { name: /^Add \d+ formats?$/ });
    await expect(add).toBeVisible();
    const count = Number((await add.innerText()).match(/\d+/)?.[0]);
    expect(count).toBeGreaterThan(1);
    await add.click();
    await expect.poll(() => mocks.doc.outputs.length).toBe(count + 1);
    expect(mocks.doc.outputs.some((output) => output.formatId === 'ig-story')).toBe(true);
    expect(mocks.doc.outputs.some((output) => output.formatId === 'x-post')).toBe(true);
    expect(mocks.doc.outputs.filter((output) => output.formatId === 'ig-post')).toHaveLength(1);
    expect(new Set(mocks.doc.outputs.map((output) => output.formatId)).size).toBe(mocks.doc.outputs.length);
    mocks.expectClean();
  });

  test('Add Formats fills a masked contain photo in the new aspect ratio', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    const originalCrop = { x: 0, y: 0, width: 8, height: 2 };
    Object.assign(mocks.doc.outputs[0].children![0], {
      fitMode: 'contain',
      crop: originalCrop,
      mask: { type: 'shape', shape: 'ellipse' },
    });
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    await page.getByRole('checkbox', { name: /Instagram Story 1080×1920/ }).click();
    await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs.length).toBe(2);
    const copy = mocks.doc.outputs[1].children![0];
    expect(copy).toMatchObject({ fitMode: 'cover' });
    const draw = computeMediaDraw({
      sourceWidth: 8, sourceHeight: 2,
      targetWidth: copy.width, targetHeight: copy.height,
      crop: copy.crop, fitMode: copy.fitMode, focalPoint: copy.focalPoint,
    });
    expect(copy.crop).toBeDefined();
    expect(draw.destination.x).toBeCloseTo(0, 8);
    expect(draw.destination.y).toBeCloseTo(0, 8);
    expect(draw.destination.width).toBeCloseTo(copy.width, 8);
    expect(draw.destination.height).toBeCloseTo(copy.height, 8);
    expect(draw.source.x).toBeGreaterThanOrEqual(originalCrop.x);
    expect(draw.source.y).toBeGreaterThanOrEqual(originalCrop.y);
    expect(draw.source.x + draw.source.width).toBeLessThanOrEqual(originalCrop.x + originalCrop.width);
    expect(draw.source.y + draw.source.height).toBeLessThanOrEqual(originalCrop.y + originalCrop.height);
    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.doc.outputs[1].children![0].fitMode).toBe('cover');
    mocks.expectClean();
  });

  test('Add Formats fills an unmasked cover crop without letterboxing', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    const originalCrop = { x: 2, y: 0, width: 4, height: 2 };
    Object.assign(mocks.doc.outputs[0].children![0], {
      fitMode: 'cover',
      crop: originalCrop,
      mask: undefined,
    });
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await page.getByRole('button', { name: 'Add format', exact: true }).click();
    await page.getByRole('checkbox', { name: /Instagram Story 1080×1920/ }).click();
    await page.getByRole('button', { name: 'Add 1 format', exact: true }).click();

    await expect.poll(() => mocks.doc.outputs.length).toBe(2);
    const copy = mocks.doc.outputs[1].children![0];
    const draw = computeMediaDraw({
      sourceWidth: 8, sourceHeight: 2,
      targetWidth: copy.width, targetHeight: copy.height,
      crop: copy.crop, fitMode: copy.fitMode, focalPoint: copy.focalPoint,
    });
    expect(copy.crop).toBeDefined();
    expect(copy.fitMode).toBe('cover');
    expect(copy.focalPoint).toBeDefined();
    expect(draw.destination.x).toBeCloseTo(0, 8);
    expect(draw.destination.y).toBeCloseTo(0, 8);
    expect(draw.destination.width).toBeCloseTo(copy.width, 8);
    expect(draw.destination.height).toBeCloseTo(copy.height, 8);
    expect(draw.source.x).toBeGreaterThanOrEqual(originalCrop.x);
    expect(draw.source.y).toBeGreaterThanOrEqual(originalCrop.y);
    expect(draw.source.x + draw.source.width).toBeLessThanOrEqual(originalCrop.x + originalCrop.width);
    expect(draw.source.y + draw.source.height).toBeLessThanOrEqual(originalCrop.y + originalCrop.height);
    expect(draw.source.width).toBeLessThan(originalCrop.width);
    mocks.expectClean();
  });
});

test.describe('Designer non-destructive cutout refinement', () => {
  test('keeps a vertically asymmetric mask aligned with a letterboxed image', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    delete mocks.doc.outputs[0].bg;
    Object.assign(mocks.doc.outputs[0].children![0], {
      src: CUTOUT_VERTICAL_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_VERTICAL_SOURCE_URL,
      originalFileId: 'source-file',
      naturalWidth: 8,
      naturalHeight: 2,
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      fitMode: 'fill',
      crop: undefined,
      focalPoint: undefined,
    });
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const center = await canvasDocumentPoint(page, 400, 300, 200, 150);
    await page.mouse.click(center.x, center.y);

    await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
    await page.getByRole('button', { name: 'Remove Background', exact: true }).click();
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
    await page.getByRole('radio', { name: 'Preserve frame', exact: true }).click();
    await page.getByRole('button', { name: 'Apply result', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children![0].maskSrc).toContain('/mock-masks/');

    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 200, 50)).toEqual([0, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 200, 125)).toEqual([255, 0, 0, 255]);
    // The cutout's red row ends at document y≈175; sample far enough below the
    // antialiased boundary that a sub-pixel layout shift cannot pick up red.
    await expect.poll(async () => {
      const rgba = await canvasRgbaAtDocumentPoint(page, 400, 300, 200, 175);
      // The bottom mask band is black; allow the tiny blue fringe the fitted
      // composite leaves at this point while still rejecting any red.
      return rgba[0] === 0 && rgba[1] === 0 && rgba[2] <= 10 && rgba[3] === 255;
    }).toBe(true);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 200, 250)).toEqual([0, 0, 0, 255]);
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({
      src: CUTOUT_VERTICAL_SOURCE_URL,
      fitMode: 'contain',
    });
    mocks.expectClean();
  });

  test('double-clicking masked text opens the text editor', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    mocks.doc.outputs[0].children = [{
      id: 'masked-text',
      type: 'text',
      text: 'Masked headline',
      x: 40,
      y: 40,
      width: 320,
      height: 80,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      fontSize: 40,
      fontFamily: 'Inter',
      fill: '#ffffff',
      maskSrc: CUTOUT_RESULT_URL,
      maskEnabled: true,
    }];
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const text = await canvasDocumentPoint(page, 400, 300, 180, 80);
    await page.mouse.dblclick(text.x, text.y);

    await expect(page.locator('[data-text-editor-id="masked-text"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    mocks.expectClean();
  });

  test('retains original pixels and restores, erases, undoes, and reloads a static cutout', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    delete mocks.doc.outputs[0].bg;
    const image = mocks.doc.outputs[0].children![0];
    Object.assign(image, {
      src: CUTOUT_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_SOURCE_URL,
      originalFileId: 'source-file',
      naturalWidth: 8,
      naturalHeight: 2,
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      fitMode: 'fill',
      crop: undefined,
      focalPoint: undefined,
    });
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const center = await canvasDocumentPoint(page, 400, 300, 200, 150);
    await page.mouse.click(center.x, center.y);

    await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
    await page.getByRole('button', { name: 'Remove Background', exact: true }).click();
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
    await page.getByRole('button', { name: 'Apply result', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children![0].maskSrc).toContain('/mock-masks/');
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({
      src: CUTOUT_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_SOURCE_URL,
      originalFileId: 'source-file',
      maskEnabled: true,
    });
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 0, 255]);

    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Brush size', exact: true }).fill('500');
    const restoredMask = mocks.doc.outputs[0].children![0].maskSrc;
    const restorePoint = await canvasDocumentPoint(page, 400, 300, 250, 150);
    await page.mouse.click(restorePoint.x, restorePoint.y);
    await expect.poll(() => mocks.doc.outputs[0].children![0].maskSrc).not.toBe(restoredMask);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 255, 255]);

    await page.getByRole('button', { name: 'Erase', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Brush size', exact: true }).fill('500');
    const erasedMask = mocks.doc.outputs[0].children![0].maskSrc;
    const erasePoint = await canvasDocumentPoint(page, 400, 300, 150, 150);
    await page.mouse.click(erasePoint.x, erasePoint.y);
    await expect.poll(() => mocks.doc.outputs[0].children![0].maskSrc).not.toBe(erasedMask);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([0, 0, 0, 255]);

    await page.keyboard.press('Control+z');
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([255, 0, 0, 255]);
    await page.keyboard.press('Control+Shift+z');
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([0, 0, 0, 255]);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    expect(mocks.doc.outputs[0].children![0].maskSrc).toContain('/mock-masks/');
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([0, 0, 0, 255]);

    const reselected = await canvasDocumentPoint(page, 400, 300, 200, 150);
    await page.mouse.click(reselected.x, reselected.y);
    await page.getByRole('button', { name: 'Show original', exact: true }).click();
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 255, 255]);
    await page.getByRole('button', { name: 'Show cutout', exact: true }).click();
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([0, 0, 0, 255]);
    mocks.expectClean();
  });

  test('keeps Restore and Erase under the pointer on a rotated and flipped static cutout', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    delete mocks.doc.outputs[0].bg;
    const image = mocks.doc.outputs[0].children![0];
    Object.assign(image, {
      src: CUTOUT_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_SOURCE_URL,
      originalFileId: 'source-file',
      naturalWidth: 8,
      naturalHeight: 2,
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      rotation: 30,
      flipX: true,
      flipY: true,
      fitMode: 'fill',
      crop: undefined,
      focalPoint: undefined,
    });
    const documentPoint = (x: number, y: number) => {
      const angle = 30 * Math.PI / 180;
      const scaledX = 400 - x;
      const scaledY = 300 - y;
      return {
        x: scaledX * Math.cos(angle) - scaledY * Math.sin(angle),
        y: scaledX * Math.sin(angle) + scaledY * Math.cos(angle),
      };
    };
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const center = documentPoint(200, 150);
    const selection = await canvasDocumentPoint(page, 400, 300, center.x, center.y);
    await page.mouse.click(selection.x, selection.y);

    await page.getByRole('tab', { name: 'AI Tools', exact: true }).click();
    await page.getByRole('button', { name: 'Remove Background', exact: true }).click();
    await page.getByRole('button', { name: 'Generate', exact: true }).click();
    await page.getByRole('button', { name: 'Apply result', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children![0].maskSrc).toContain('/mock-masks/');

    const restore = documentPoint(250, 100);
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Brush size', exact: true }).fill('40');
    const restorePoint = await canvasDocumentPoint(page, 400, 300, restore.x, restore.y);
    await page.mouse.click(restorePoint.x, restorePoint.y);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, restore.x, restore.y)).toEqual([0, 0, 255, 255]);
    const restoreControl = documentPoint(250, 140);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, restoreControl.x, restoreControl.y)).toEqual([0, 0, 0, 255]);

    const erase = documentPoint(150, 100);
    const eraseEnd = documentPoint(150, 120);
    await page.getByRole('button', { name: 'Erase', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Brush size', exact: true }).fill('40');
    const erasePoint = await canvasDocumentPoint(page, 400, 300, erase.x, erase.y);
    const eraseEndPoint = await canvasDocumentPoint(page, 400, 300, eraseEnd.x, eraseEnd.y);
    await page.mouse.move(erasePoint.x, erasePoint.y);
    await page.mouse.down();
    await page.mouse.move(eraseEndPoint.x, eraseEndPoint.y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, erase.x, erase.y)).toEqual([0, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, eraseEnd.x, eraseEnd.y)).toEqual([0, 0, 0, 255]);
    const eraseControl = documentPoint(150, 150);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, eraseControl.x, eraseControl.y)).toEqual([255, 0, 0, 255]);
    mocks.expectClean();
  });

  test('applies a still-image clip mask in the overlay and real video-frame renderer', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = motionDoc();
    mocks.doc.outputs[0].width = 400;
    mocks.doc.outputs[0].height = 300;
    mocks.doc.outputs[0].durationMs = 4000;
    const track = mocks.doc.outputs[0].tracks[0];
    mocks.doc.outputs[0].tracks = [track];
    track.type = 'image';
    Object.assign(track.clips[0], {
      src: CUTOUT_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_SOURCE_URL,
      originalFileId: 'source-file',
      mediaType: 'image',
      naturalWidth: 8,
      naturalHeight: 2,
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      fitMode: 'fill',
    });
    await mocks.install(page);
    await openDesigner(page, mocks);
    await fitDesignerCanvas(page);
    await page.getByRole('slider', { name: 'Clip', exact: true }).first().click();

    await page.getByRole('button', { name: 'Remove Background', exact: true }).click();
    await page.getByRole('button', { name: 'Apply result', exact: true }).click();
    await expect.poll(() => mocks.savedClips()[0].maskSrc).toContain('/mock-masks/');
    expect([...mocks.maskUploadInternal.values()]).toEqual(['design-asset']);
    expect(mocks.savedClips()[0]).toMatchObject({
      src: CUTOUT_SOURCE_URL,
      fileId: 'source-file',
      originalSrc: CUTOUT_SOURCE_URL,
      originalFileId: 'source-file',
      mediaType: 'image',
      maskEnabled: true,
    });
    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    await expect.poll(() => renderedFrameRgba(framePage, mocks, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => renderedFrameRgba(framePage, mocks, 250, 150)).toEqual([0, 0, 0, 255]);
    await framePage.close();
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 0, 255]);

    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('spinbutton', { name: 'Brush size', exact: true }).fill('500');
    const restoredMask = mocks.savedClips()[0].maskSrc;
    const restorePoint = await canvasDocumentPoint(page, 400, 300, 250, 150);
    await page.mouse.click(restorePoint.x, restorePoint.y);
    await expect.poll(() => mocks.savedClips()[0].maskSrc).not.toBe(restoredMask);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 255, 255]);

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.savedClips()[0].maskSrc).toContain('/mock-masks/');
    await fitDesignerCanvas(page);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 300, 250, 150)).toEqual([0, 0, 255, 255]);
    await expect.poll(() => renderedFrameRgba(page, mocks, 150, 150)).toEqual([255, 0, 0, 255]);
    await expect.poll(() => renderedFrameRgba(page, mocks, 250, 150)).toEqual([0, 0, 255, 255]);
    expect([...mocks.maskUploadInternal.values()]).toEqual(['design-asset', 'design-asset']);
    mocks.expectClean();
  });
});

const pathfinderDoc = (count = 3): DesignerDocSnapshot => {
  const doc = staticCropDoc();
  doc.outputs[0].children = Array.from({ length: count }, (_, index) => ({
    id: `shape-${index + 1}`,
    name: `Shape ${index + 1}`,
    type: 'shape',
    shape: 'rect',
    x: index * 50,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    fill: '#ff0000',
  }));
  return doc;
};

async function selectPathfinderShapes(page: Page, count: number) {
  if (count < 2) throw new Error('Pathfinder tests require at least two shapes');
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: /Select All Layers/ }).click();
}

async function runPathfinder(page: Page, operation: string) {
  await page.getByRole('menuitem', { name: 'Layer', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Pathfinder', exact: false }).hover();
  await page.getByRole('menuitem', { name: operation, exact: true }).click();
}

test.describe('Designer multi-shape Pathfinder', () => {
  test('unites three selected shapes and restores them with one undo', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = pathfinderDoc();
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    await selectPathfinderShapes(page, 3);
    await runPathfinder(page, 'Unite');

    await expect.poll(() => mocks.doc.outputs[0].children).toHaveLength(1);
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({ type: 'path' });
    await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children).toHaveLength(3);
    mocks.expectClean();
  });

  test('preserves a contained result as one even-odd compound path', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = pathfinderDoc(2);
    mocks.doc.outputs[0].children![0].width = 200;
    Object.assign(mocks.doc.outputs[0].children![1], { x: 50, y: 20, width: 100, height: 60 });
    await mocks.install(page);
    await openStaticDesigner(page, mocks);

    await selectPathfinderShapes(page, 2);
    await runPathfinder(page, 'Minus Front');

    await expect.poll(() => mocks.doc.outputs[0].children).toHaveLength(1);
    expect(mocks.doc.outputs[0].children![0]).toMatchObject({
      type: 'path',
      fillRule: 'evenodd',
    });
    expect(mocks.doc.outputs[0].children![0].subpaths).toHaveLength(2);
    await page.getByRole('button', { name: 'Undo (Ctrl+Z)', exact: true }).click();
    await expect.poll(() => mocks.doc.outputs[0].children).toHaveLength(2);
    mocks.expectClean();
  });
});

const staticBlendDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'image',
  outputs: [{
    id: 'blend-static',
    formatId: 'blend-static',
    name: 'Blend static',
    width: 400,
    height: 100,
    background: '#ffffff',
    tracks: [],
    children: [
      { id: 'base-left', type: 'shape', shape: 'rect', fill: '#3a7bd5', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
      { id: 'base-right', type: 'shape', shape: 'rect', fill: '#d53a7b', x: 100, y: 0, width: 300, height: 100, rotation: 0, opacity: 1 },
      { id: 'text', type: 'text', text: 'B', fontFamily: 'Inter', fontSize: 72, fill: '#808080', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
      { id: 'shape', type: 'shape', shape: 'rect', fill: '#808080', x: 100, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
      { id: 'image', type: 'image', src: REPLACEMENT_IMAGE_URL, fileId: 'replacement-image-file', naturalWidth: 8, naturalHeight: 2, fitMode: 'fill', x: 200, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
      { id: 'group', type: 'group', x: 300, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
      { id: 'group-child', parentId: 'group', type: 'shape', shape: 'rect', fill: '#808080', x: 300, y: 0, width: 100, height: 100, rotation: 0, opacity: 1 },
    ],
  }],
});

const videoBlendDoc = (): DesignerDocSnapshot => ({
  version: 9,
  mode: 'video',
  outputs: [{
    id: 'blend-video',
    formatId: 'blend-video',
    name: 'Blend video',
    width: 400,
    height: 300,
    durationMs: 4000,
    tracks: [
      {
        id: 'blend-base', type: 'shape',
        clips: [{ id: 'blend-base-clip', shape: 'rect', fill: '#3a7bd5', startMs: 0, endMs: 4000, x: 0, y: 0, width: 400, height: 300 }],
      },
      {
        id: 'blend-shape', type: 'shape',
        clips: [{ id: 'blend-shape-clip', shape: 'rect', fill: '#808080', startMs: 0, endMs: 4000, x: 50, y: 50, width: 100, height: 100 }],
      },
      {
        id: 'blend-image', type: 'image',
        clips: [{ id: 'blend-image-clip', src: REPLACEMENT_IMAGE_URL, fileId: 'replacement-image-file', mediaType: 'image', naturalWidth: 8, naturalHeight: 2, fitMode: 'fill', startMs: 0, endMs: 4000, x: 200, y: 50, width: 100, height: 100 }],
      },
    ],
  }],
});

test.describe('Designer blend controls and renderer parity', () => {
  test('applies the shared Inspector selector to text, shape, image and groups with visible output and persistence', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticBlendDoc();
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await fitDesignerCanvas(page);
    const select = page.getByRole('combobox', { name: 'Blend mode', exact: true });
    const normal = [128, 128, 128, 255];

    for (const [id, x] of [['text', 50], ['shape', 150], ['image', 250]] as const) {
      const point = await canvasDocumentPoint(page, 400, 100, x, 50);
      await page.mouse.click(point.x, point.y);
      await page.getByRole('tab', { name: id === 'text' ? 'Effects' : 'Style', exact: true }).click();
      await expect(select).toBeVisible();
      for (const blendMode of ['multiply', 'screen', 'overlay', 'soft-light']) {
        await select.selectOption(blendMode);
        await expect.poll(() => mocks.doc.outputs[0].children!.find((el) => el.id === id)?.blendMode).toBe(blendMode);
        if (id === 'shape') {
          await expect.poll(() => canvasRgbaAtDocumentPoint(page, 400, 100, 150, 50)).not.toEqual(normal);
        }
      }
    }

    await page.getByRole('tab', { name: 'Layers', exact: true }).click();
    await page.getByRole('option', { name: /\bGroup\b/ }).click();
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click();
    await page.getByRole('tab', { name: 'Style', exact: true }).click();
    for (const blendMode of ['multiply', 'screen', 'overlay', 'soft-light']) {
      await select.selectOption(blendMode);
      await expect.poll(() => mocks.doc.outputs[0].children!.find((el) => el.id === 'group')?.blendMode).toBe(blendMode);
    }

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    for (const id of ['text', 'shape', 'image', 'group']) {
      expect(mocks.doc.outputs[0].children!.find((el) => el.id === id)?.blendMode).toBe('soft-light');
    }
    mocks.expectClean();
  });

  test('preserves native clip modes in the Inspector and real frame renderer', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = videoBlendDoc();
    await mocks.install(page);
    await openDesigner(page, mocks);
    const framePage = await page.context().newPage();
    await mocks.install(framePage);
    const select = page.getByRole('combobox', { name: 'Blend', exact: true });
    const normal = [128, 128, 128, 255];

    await page.getByRole('slider', { name: 'Clip', exact: true }).nth(1).click();
    for (const blendMode of ['multiply', 'screen', 'overlay', 'soft-light']) {
      await select.selectOption(blendMode);
      await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'blend-shape-clip')?.blendMode).toBe(blendMode);
      await expect.poll(() => renderedFrameRgba(framePage, mocks, 100, 100)).not.toEqual(normal);
    }
    await framePage.close();

    await clipOnTrack(page, 'Image').click();
    for (const blendMode of ['multiply', 'screen', 'overlay', 'soft-light']) {
      await select.selectOption(blendMode);
      await expect.poll(() => mocks.savedClips().find((clip) => clip.id === 'blend-image-clip')?.blendMode).toBe(blendMode);
    }

    await saveDesign(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.savedClips().find((clip) => clip.id === 'blend-shape-clip')?.blendMode).toBe('soft-light');
    expect(mocks.savedClips().find((clip) => clip.id === 'blend-image-clip')?.blendMode).toBe('soft-light');
    mocks.expectClean();
  });
});

test.describe('Designer mobile workspace', () => {
  test('exposes the shared blend selector in the Inspector', async ({ page }) => {
    const mocks = new DesignerMocks();
    mocks.doc = staticCropDoc();
    await mocks.install(page);
    await page.goto(`/media/designer?designId=${DESIGN_ID}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await fitDesignerCanvas(page);
    const center = await canvasDocumentPoint(page, 400, 300, 200, 150);
    await page.mouse.click(center.x, center.y);
    const inspectorButton = page.getByRole('button', { name: 'Inspector', exact: true });
    if (await inspectorButton.isVisible()) await inspectorButton.click();
    await page.getByRole('tab', { name: 'Style', exact: true }).click();

    const select = page.getByRole('combobox', { name: 'Blend mode', exact: true });
    await expect(select).toBeVisible();
    await select.selectOption('soft-light');
    await expect.poll(() => mocks.doc.outputs[0].children![0].blendMode).toBe('soft-light');
    mocks.expectClean();
  });
});

test.describe('Designer rich text editing (real browser)', () => {
  test('Enter preserves text and pasted styles survive autosave and reload', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mocks = new DesignerMocks();
    mocks.doc = richTextDoc();
    mocks.name = 'Rich text browser E2E';
    await mocks.install(page);
    await openStaticDesigner(page, mocks);
    await page.keyboard.press('Control+k');
    await page.getByRole('button', { name: /Workspace ▸ Layers/ }).click();

    await page.getByRole('option', { name: /Original headline/ }).click();
    await page.getByRole('application', { name: 'Design canvas' }).focus();
    await page.keyboard.press('Enter');
    const editor = page.locator('[data-text-editor-id]');
    await expect(editor).toBeVisible();
    await expect(editor).toHaveText('Original headline');

    const fallbacks = Array.from({ length: 30 }, (_, i) => `'Fallback ${i}'`).join(', ');
    const html = `<span style="font-family: 'Helvetica Neue', ${fallbacks}; font-size: 0.875em; font-weight: 700">Rich text persisted</span>`;
    await editor.evaluate((el, value) => {
      document.execCommand('insertHTML', false, value);
    }, html);
    await editor.evaluate((el) => el.blur());
    await expect.poll(() => mocks.designWrites, { timeout: 15_000 }).toBeGreaterThan(0);

    let child = mocks.doc.outputs[0].children![0];
    expect(child).toMatchObject({
      text: 'Rich text persisted',
      richText: [{ text: 'Rich text persisted', fontFamily: 'Helvetica Neue', fontWeight: 700 }],
    });
    expect(child.richText?.[0].fontSize).toBeUndefined();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole('option', { name: /Rich text persisted/ }).click();
    await page.getByRole('application', { name: 'Design canvas' }).focus();
    await page.keyboard.press('Enter');
    await expect(editor).toHaveText('Rich text persisted');

    await editor.evaluate((el) => {
      const html = `<span style="font-weight:700">${'a'.repeat(12000)}</span><span style="font-style:italic">${'b'.repeat(8500)}</span>`;
      document.execCommand('insertHTML', false, html);
    });
    await editor.evaluate((el) => el.blur());
    await expect.poll(() => mocks.designWrites, { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(page.getByText('Pasted text was shortened to the 20,000-character limit.')).toBeVisible();

    child = mocks.doc.outputs[0].children![0];
    expect(child.text).toHaveLength(20000);
    expect(child.richText).toHaveLength(2);
    expect(child.richText?.[0].text).toHaveLength(12000);
    expect(child.richText?.[1].text).toHaveLength(8000);
    expect(child.richText?.[1].fontStyle).toBe('italic');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.konvajs-content').first()).toBeVisible({ timeout: 60_000 });
    expect(mocks.doc.outputs[0].children![0].text).toHaveLength(20000);
    mocks.expectClean();
  });
});
