import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const remote = vi.hoisted(() => ({
  fetch: vi.fn(),
  extract: vi.fn(),
  extractStream: vi.fn(),
}));
vi.mock('@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch', () => ({
  safeFetch: remote.fetch,
}));
vi.mock('../video-frame', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../video-frame')>()),
  extractVideoFrameInfo: remote.extract,
  extractVideoFrameInfoFromStream: remote.extractStream,
}));

import { DesignPreviewService } from './design-preview.service';

const imageDoc: any = {
  mode: 'image',
  outputs: [
    { id: 'out-1', formatId: 'square', name: 'Square', width: 1080, height: 1080, children: [{ type: 'text' }] },
  ],
};

const videoDoc: any = {
  mode: 'video',
  outputs: [
    {
      id: 'out-1',
      formatId: 'reel',
      name: 'Reel',
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 5000,
      tracks: [
        {
          id: 'tr-1',
          type: 'text',
          clips: [
            {
              id: 'clip-1',
              startMs: 0,
              endMs: 2000,
              text: 'Hello',
              x: 10,
              y: 20,
              width: 300,
              height: 80,
            },
          ],
        },
      ],
    },
  ],
};

// A video doc whose t=0 content is a video clip — the case that used to
// render as a pure black fallback base.
const videoClipDoc: any = {
  mode: 'video',
  outputs: [
    {
      id: 'out-1',
      formatId: 'reel',
      name: 'Reel',
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 5000,
      tracks: [
        {
          id: 'tr-vid',
          type: 'video',
          clips: [
            {
              id: 'clip-vid',
              startMs: 0,
              endMs: 5000,
              src: '/uploads/org-1/vid.mp4',
              fileId: 'file-vid-1',
            },
          ],
        },
      ],
    },
  ],
};

// Same as videoClipDoc but the clip predates fileId — only a src URL.
const videoClipSrcOnlyDoc: any = {
  mode: 'video',
  outputs: [
    {
      id: 'out-1',
      formatId: 'reel',
      name: 'Reel',
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 5000,
      tracks: [
        {
          id: 'tr-vid',
          type: 'video',
          clips: [
            {
              id: 'clip-vid',
              startMs: 0,
              endMs: 5000,
              src: '/uploads/org-1/vid.mp4',
            },
          ],
        },
      ],
    },
  ],
};

describe('DesignPreviewService', () => {
  let renderService: {
    renderPage: ReturnType<typeof vi.fn>;
    assertVisualAssets: ReturnType<typeof vi.fn>;
  };
  let storageService: { getLocalAdapterForOrg: ReturnType<typeof vi.fn> };
  let fileService: {
    saveFile: ReturnType<typeof vi.fn>;
    getByIds: ReturnType<typeof vi.fn>;
    getFileByPath: ReturnType<typeof vi.fn>;
  };
  let videoThumbnailService: { generateForFile: ReturnType<typeof vi.fn> };
  let adapter: { writeBuffer: ReturnType<typeof vi.fn>; removeFile: ReturnType<typeof vi.fn> };
  let service: DesignPreviewService;

  beforeEach(() => {
    remote.fetch.mockReset();
    remote.extract.mockReset().mockResolvedValue({ frame: null, hasVideoStream: true, hasAudioStream: false });
    remote.extractStream.mockReset().mockResolvedValue({ frame: null, hasVideoStream: true, hasAudioStream: false });
    renderService = {
      renderPage: vi.fn().mockResolvedValue(Buffer.from('png')),
      assertVisualAssets: vi.fn().mockResolvedValue(undefined),
    };
    adapter = {
      writeBuffer: vi.fn().mockResolvedValue('/uploads/preview-1.png'),
      removeFile: vi.fn().mockResolvedValue(undefined),
    };
    storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue(adapter),
    };
    fileService = {
      saveFile: vi.fn().mockResolvedValue({ id: 'file-1', path: '/uploads/preview-1.png' }),
      getByIds: vi.fn().mockResolvedValue([]),
      getFileByPath: vi.fn().mockResolvedValue(null),
    };
    videoThumbnailService = {
      generateForFile: vi.fn().mockResolvedValue(null),
    };
    service = new DesignPreviewService(
      renderService as any,
      storageService as any,
      fileService as any,
      videoThumbnailService as any
    );
  });

  describe('renderPreviewBuffer', () => {
    it('renders an image doc as-is, output 0 page 1', async () => {
      const out = await service.renderPreviewBuffer(imageDoc, { orgId: 'org-1' });

      expect(out).toEqual(Buffer.from('png'));
      expect(renderService.renderPage).toHaveBeenCalledWith(imageDoc, 0, { orgId: 'org-1' }, 0);
    });

    it('renders a later image output and page without changing default callers', async () => {
      const pagedDoc = {
        ...imageDoc,
        outputs: [
          imageDoc.outputs[0],
          {
            ...imageDoc.outputs[0],
            id: 'out-2',
            pages: [{ id: 'page-2', children: [{ type: 'text' }] }],
          },
        ],
      };
      await service.renderPreviewBuffer(pagedDoc, {
        orgId: 'org-1', outputIndex: 1, pageNumber: 1, pixelRatio: 0.625,
      });

      expect(renderService.assertVisualAssets).toHaveBeenCalledWith(
        pagedDoc,
        1,
        { orgId: 'org-1', outputIndex: 1, pageNumber: 1, pixelRatio: 0.625 },
        1,
      );
      expect(renderService.renderPage).toHaveBeenCalledWith(
        pagedDoc,
        1,
        { orgId: 'org-1', outputIndex: 1, pageNumber: 1, pixelRatio: 0.625 },
        1,
      );
    });

    it('projects a later video output through its own poster', async () => {
      const doc = {
        ...videoDoc,
        outputs: [
          videoDoc.outputs[0],
          { ...videoDoc.outputs[0], id: 'out-2', name: 'Second reel' },
        ],
      };
      await service.renderPreviewBuffer(doc, { orgId: 'org-1', outputIndex: 1 });

      const [renderDoc, outputIndex, , pageNumber] = renderService.renderPage.mock.calls[0];
      expect(outputIndex).toBe(1);
      expect(pageNumber).toBe(0);
      expect(renderDoc.outputs[1].children[0].type).toBe('text');
    });

    it('projects a video doc through the poster before rendering', async () => {
      await service.renderPreviewBuffer(videoDoc, { orgId: 'org-1' });

      const [renderDoc, outputIndex] = renderService.renderPage.mock.calls[0];
      expect(outputIndex).toBe(0);
      // The projected output is a synthetic IMAGE output: no tracks, the t=0
      // clip as a text element.
      const output = renderDoc.outputs[0];
      expect(output.tracks).toBeUndefined();
      expect(Array.isArray(output.children)).toBe(true);
      expect(output.children).toHaveLength(1);
      expect(output.children[0]).toMatchObject({ type: 'text', text: 'Hello' });
      // The source doc is not mutated.
      expect(videoDoc.outputs[0].tracks).toHaveLength(1);
    });

    it('labels an audio-only design instead of producing a black card', async () => {
      const audioDoc = structuredClone(videoDoc);
      audioDoc.outputs[0].tracks[0].type = 'audio';

      await service.renderPreviewBuffer(audioDoc, { orgId: 'org-1' });

      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children).toHaveLength(2);
      expect(renderDoc.outputs[0].children[1]).toMatchObject({
        type: 'text',
        text: 'Audio-only design',
        fill: '#FFFFFF',
      });
      expect(audioDoc.outputs[0].tracks[0].type).toBe('audio');
    });

    it('rejects when the underlying render rejects', async () => {
      renderService.renderPage.mockRejectedValue(new Error('video output'));

      await expect(service.renderPreviewBuffer(videoDoc)).rejects.toThrow('video output');
    });

    it('draws a video clip from its File thumbnail poster', async () => {
      fileService.getByIds.mockResolvedValue([
        { id: 'file-vid-1', thumbnail: '/uploads/org-1/thumb-1.jpg' },
      ]);

      await service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' });

      const [renderDoc] = renderService.renderPage.mock.calls[0];
      const children = renderDoc.outputs[0].children;
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/thumb-1.jpg',
        fitMode: 'cover',
        width: 1080,
        height: 1920,
      });
      // A stored thumbnail needs no extraction.
      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
    });

    it('uses an image File directly when it is placed on a video track', async () => {
      fileService.getByIds.mockResolvedValue([
        { id: 'file-vid-1', type: 'image', path: '/uploads/org-1/still.jpg', thumbnail: null },
      ]);

      await service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' });

      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/still.jpg',
      });
    });

    it('uses a MIME-typed image File directly on a video track', async () => {
      fileService.getByIds.mockResolvedValue([
        { id: 'file-vid-1', type: 'image/jpeg', path: '/uploads/org-1/legacy.jpg', thumbnail: null },
      ]);

      await service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' });

      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/legacy.jpg',
      });
    });

    it('self-heals a missing thumbnail through the owning storage adapter', async () => {
      fileService.getByIds.mockResolvedValue([{ id: 'file-vid-1', thumbnail: null }]);
      videoThumbnailService.generateForFile.mockResolvedValue('/uploads/org-1/thumb-new.jpg');

      await service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' });

      expect(videoThumbnailService.generateForFile).toHaveBeenCalledWith(
        'org-1',
        'file-vid-1'
      );
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/thumb-new.jpg',
      });
    });

    it('fails instead of rendering black when extraction yields nothing', async () => {
      fileService.getByIds.mockResolvedValue([{ id: 'file-vid-1', thumbnail: null }]);
      videoThumbnailService.generateForFile.mockResolvedValue(null);

      await expect(service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' }))
        .rejects.toThrow('Required time-zero poster');

      expect(renderService.renderPage).not.toHaveBeenCalled();
    });

    it('fails instead of rendering black when poster resolution fails', async () => {
      fileService.getByIds.mockRejectedValue(new Error('db down'));

      await expect(service.renderPreviewBuffer(videoClipDoc, { orgId: 'org-1' }))
        .rejects.toThrow('db down');

      expect(renderService.renderPage).not.toHaveBeenCalled();
      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
    });

    it('fails a required video poster when no org context can resolve it', async () => {
      await expect(service.renderPreviewBuffer(videoClipDoc))
        .rejects.toThrow('Required time-zero poster');

      expect(fileService.getByIds).not.toHaveBeenCalled();
      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
      expect(renderService.renderPage).not.toHaveBeenCalled();
    });

    it('resolves a fileId-less clip by its src path (stored thumbnail)', async () => {
      fileService.getFileByPath.mockResolvedValue({
        id: 'file-vid-1',
        thumbnail: '/uploads/org-1/thumb-1.jpg',
      });

      await service.renderPreviewBuffer(videoClipSrcOnlyDoc, { orgId: 'org-1' });

      expect(fileService.getFileByPath).toHaveBeenCalledWith('org-1', '/uploads/org-1/vid.mp4');
      expect(fileService.getByIds).not.toHaveBeenCalled();
      expect(videoThumbnailService.generateForFile).not.toHaveBeenCalled();
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/thumb-1.jpg',
      });
    });

    it('self-heals a fileId-less clip whose File row has no thumbnail yet', async () => {
      fileService.getFileByPath.mockResolvedValue({ id: 'file-vid-1', thumbnail: null });
      videoThumbnailService.generateForFile.mockResolvedValue('/uploads/org-1/thumb-new.jpg');

      await service.renderPreviewBuffer(videoClipSrcOnlyDoc, { orgId: 'org-1' });

      expect(videoThumbnailService.generateForFile).toHaveBeenCalledWith(
        'org-1',
        'file-vid-1'
      );
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0]).toMatchObject({
        type: 'image',
        src: '/uploads/org-1/thumb-new.jpg',
      });
    });

    it('extracts a poster from a remote video with no File row', async () => {
      const doc = structuredClone(videoClipSrcOnlyDoc);
      doc.outputs[0].tracks[0].clips[0].src = 'https://cdn.example.test/clip.mp4';
      doc.outputs[0].tracks[0].clips[0].endMs = 26280;
      remote.fetch.mockResolvedValue({
        ok: true,
        headers: { get: () => null },
        body: new ReadableStream({ start(controller) { controller.close(); } }),
      });
      remote.extractStream.mockResolvedValue({
        frame: Buffer.from('jpeg'), hasVideoStream: true, hasAudioStream: false,
      });

      await service.renderPreviewBuffer(doc, { orgId: 'org-1' });

      expect(remote.fetch).toHaveBeenCalledWith('https://cdn.example.test/clip.mp4');
      expect(remote.extractStream).toHaveBeenCalledOnce();
      expect(remote.extract).not.toHaveBeenCalled();
      const [renderDoc] = renderService.renderPage.mock.calls[0];
      expect(renderDoc.outputs[0].children[0].src).toBe(
        `data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`
      );
    });

    it('retries a remote poster extraction that previously failed', async () => {
      const doc = structuredClone(videoClipSrcOnlyDoc);
      doc.outputs[0].tracks[0].clips[0].src = 'https://cdn.example.test/clip.mp4';
      remote.fetch.mockImplementation(async () => ({
        ok: true,
        headers: { get: () => null },
        body: new ReadableStream({ start(controller) { controller.close(); } }),
      }));

      await expect(service.renderPreviewBuffer(doc, { orgId: 'org-1' }))
        .rejects.toThrow('Required time-zero poster');

      remote.extractStream.mockResolvedValue({
        frame: Buffer.from('jpeg'), hasVideoStream: true, hasAudioStream: false,
      });
      await service.renderPreviewBuffer(doc, { orgId: 'org-1' });

      expect(remote.fetch).toHaveBeenCalledTimes(2);
      expect(renderService.renderPage).toHaveBeenCalledTimes(1);
    });

    it('fails a fileId-less clip whose src matches no File row', async () => {
      fileService.getFileByPath.mockResolvedValue(null);

      await expect(service.renderPreviewBuffer(videoClipSrcOnlyDoc, { orgId: 'org-1' }))
        .rejects.toThrow('Required time-zero poster');
      expect(renderService.renderPage).not.toHaveBeenCalled();
    });

    it('allows an intentionally invisible clip to have no poster', async () => {
      const doc = structuredClone(videoClipDoc);
      doc.outputs[0].tracks[0].clips[0].opacity = 0;

      await service.renderPreviewBuffer(doc, { orgId: 'org-1' });

      expect(renderService.renderPage).toHaveBeenCalledTimes(1);
    });

    it('propagates document-aware asset validation failures', async () => {
      renderService.assertVisualAssets.mockRejectedValue(new Error('unreadable image'));

      await expect(service.renderPreviewBuffer(imageDoc, { orgId: 'org-1' }))
        .rejects.toThrow('unreadable image');
      expect(renderService.renderPage).not.toHaveBeenCalled();
    });
  });

  describe('preview persistence', () => {
    it('savePreview returns the persisted file id and path', async () => {
      const buffer = Buffer.from('png-bytes');

      await expect(service.savePreview('org-1', buffer)).resolves.toEqual({
        id: 'file-1',
        path: '/uploads/preview-1.png',
      });
    });

    it('uploadPreview writes the buffer and registers an internal design-preview file', async () => {
      const buffer = Buffer.from('png-bytes');

      const fileId = await service.uploadPreview('org-1', buffer);

      expect(fileId).toBe('file-1');
      expect(storageService.getLocalAdapterForOrg).toHaveBeenCalledWith('org-1', true);
      expect(adapter.writeBuffer).toHaveBeenCalledWith(buffer, 'image/png');
      expect(fileService.saveFile).toHaveBeenCalledWith(
        'org-1',
        expect.stringMatching(/^design-preview-\d+\.png$/),
        '/uploads/preview-1.png',
        expect.stringMatching(/^design-preview-\d+\.png$/),
        undefined,
        buffer.length,
        { internal: 'design-preview' }
      );
    });

    it('removes the stored object when the File row save fails', async () => {
      fileService.saveFile.mockRejectedValue(new Error('db down'));

      await expect(service.uploadPreview('org-1', Buffer.from('x'))).rejects.toThrow('db down');
      expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/preview-1.png');
    });

    it('rejects an over-quota preview before writing or saving it', async () => {
      storageService.assertWithinQuota.mockRejectedValueOnce(
        Object.assign(new Error('Hosted storage limit reached'), { status: 402 })
      );

      await expect(service.savePreview('org-1', Buffer.from('png-bytes'))).rejects.toMatchObject({
        status: 402,
      });
      expect(storageService.assertWithinQuota).toHaveBeenCalledWith('org-1', 10);
      expect(adapter.writeBuffer).not.toHaveBeenCalled();
      expect(fileService.saveFile).not.toHaveBeenCalled();
    });
  });
});
