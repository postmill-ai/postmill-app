import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HttpException } from '@nestjs/common';
import { DesignerDesignTool } from './designer.design.tool';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { DesignPreviewService } from '@postmill-ai/nestjs-libraries/media/design-render/design-preview.service';
import { FULL_PERMISSIONS } from './__tests__/tool-test.harness';

const makeImageDoc = () => ({
  mode: 'image' as const,
  version: 2,
  outputs: [
    {
      id: 'out-1',
      formatId: 'instagram-square',
      name: 'Instagram Square',
      width: 1080,
      height: 1080,
      background: '#ffffff',
      children: [
        {
          id: 'el-1',
          type: 'text' as const,
          x: 0,
          y: 0,
          width: 100,
          height: 50,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          text: 'Hello',
        },
      ],
    },
  ],
});

const makeVideoDoc = () => ({
  mode: 'video' as const,
  version: 2,
  outputs: [
    {
      id: 'out-1',
      formatId: 'instagram-square',
      name: 'Instagram Square',
      width: 1080,
      height: 1080,
      fps: 30,
      durationMs: 10000,
      tracks: [{ id: 'trk-1', type: 'video' as const, clips: [] }],
    },
  ],
});

function withTestPermissions(access: Record<string, any>) {
  if (access?.mode === 'user' || access?.mode === 'comms') {
    return { permissions: FULL_PERMISSIONS, ...access };
  }
  return access;
}

const makeContext = (access: Record<string, any> = { mode: 'user' }) => ({
  requestContext: {
    get: (key: string) => {
      if (key === 'organization') return JSON.stringify({ id: 'org-1' });
      if (key === 'user') return JSON.stringify({ id: 'user-1' });
      if (key === 'access') return JSON.stringify(withTestPermissions(access));
      return undefined;
    },
  },
});

describe('DesignerDesignTool', () => {
  let designerDocService: DesignerDocService;
  let designService: {
    getDesign: ReturnType<typeof vi.fn>;
    instantiateTemplate: ReturnType<typeof vi.fn>;
    createDesign: ReturnType<typeof vi.fn>;
    updateDesign: ReturnType<typeof vi.fn>;
    createVersion: ReturnType<typeof vi.fn>;
  };
  let designRenderService: {
    renderPage: ReturnType<typeof vi.fn>;
  };
  let storageService: {
    assertWithinQuota: ReturnType<typeof vi.fn>;
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
  };
  let writeBuffer: ReturnType<typeof vi.fn>;
  let fileService: {
    saveFile: ReturnType<typeof vi.fn>;
  };
  let tool: DesignerDesignTool;

  beforeEach(() => {
    designerDocService = new DesignerDocService();
    designService = {
      getDesign: vi.fn().mockResolvedValue({ id: 'd3', doc: makeImageDoc() }),
      instantiateTemplate: vi.fn(),
      createDesign: vi.fn(),
      updateDesign: vi.fn(),
      createVersion: vi.fn().mockResolvedValue({ id: 'version-1' }),
    };
    designRenderService = {
      renderPage: vi.fn().mockResolvedValue(Buffer.from('png')),
    };
    writeBuffer = vi.fn().mockResolvedValue('http://localhost/uploads/preview.png');
    storageService = {
      assertWithinQuota: vi.fn().mockResolvedValue(undefined),
      getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer }),
    };
    fileService = {
      saveFile: vi.fn().mockResolvedValue({
        id: 'file-1',
        path: 'http://localhost/uploads/preview.png',
      }),
    };
    const previewService = new DesignPreviewService(
      designRenderService as any,
      storageService as any,
      fileService as any,
      {} as any
    );
    tool = new DesignerDesignTool(
      designerDocService,
      designService as any,
      designRenderService as any,
      previewService
    );
  });

  it('creates an image design with a preview file and URL', async () => {
    designService.createDesign.mockResolvedValue({ id: 'd1' });

    const t = tool.run();
    const res = await t.execute({ name: 'Hero', doc: makeImageDoc() } as any, makeContext() as any);

    expect(designService.createDesign).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      expect.objectContaining({
        name: 'Hero',
        width: 1080,
        height: 1080,
        previewFileId: 'file-1',
      })
    );
    const savedDoc = designService.createDesign.mock.calls[0][2].doc;
    expect(savedDoc.mode).toBe('image');
    expect(savedDoc.outputs[0].children[0].originId).toBe(savedDoc.outputs[0].children[0].id);
    expect(res).toEqual({
      designId: 'd1',
      previewFileId: 'file-1',
      previewUrl: 'http://localhost/uploads/preview.png',
    });
    // The preview must be stored as an internal artifact, never a visible
    // Files-library upload.
    expect(fileService.saveFile).toHaveBeenCalledWith(
      'org-1',
      expect.stringMatching(/^design-preview-\d+\.png$/),
      'http://localhost/uploads/preview.png',
      expect.stringMatching(/^design-preview-\d+\.png$/),
      undefined,
      Buffer.from('png').length,
      { internal: 'design-preview' }
    );
  });

  it('uses a template when templateId is provided', async () => {
    designService.instantiateTemplate.mockResolvedValue(makeImageDoc());
    designService.createDesign.mockResolvedValue({ id: 'd2' });

    const t = tool.run();
    const res = await t.execute({ name: 'From template', templateId: 't1' } as any, makeContext() as any);

    expect(designService.instantiateTemplate).toHaveBeenCalledWith('org-1', 't1');
    expect(designService.createDesign).toHaveBeenCalled();
    expect(res.designId).toBe('d2');
  });

  it('updates an existing design when designId is provided', async () => {
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    const res = await t.execute(
      { name: 'Renamed', designId: 'd3', doc: makeImageDoc() } as any,
      makeContext() as any
    );

    expect(designService.updateDesign).toHaveBeenCalledWith(
      'org-1',
      'd3',
      expect.objectContaining({ name: 'Renamed', width: 1080, height: 1080 })
    );
    expect(res.designId).toBe('d3');
  });

  it('does not overwrite name on update when it is absent', async () => {
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    await t.execute({ designId: 'd3', doc: makeImageDoc() } as any, makeContext() as any);

    const payload = designService.updateDesign.mock.calls[0][2];
    expect(payload).not.toHaveProperty('name');
  });

  it('preserves the existing document for a name-only update', async () => {
    const existingDoc = makeImageDoc();
    designService.getDesign.mockResolvedValue({ id: 'd3', doc: existingDoc });
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    const res = await t.execute(
      { name: 'Renamed', designId: 'd3' } as any,
      makeContext() as any
    );

    expect(designService.getDesign).toHaveBeenCalledWith('org-1', 'd3');
    expect(designService.updateDesign).toHaveBeenCalledWith('org-1', 'd3', { name: 'Renamed' });
    expect(designRenderService.renderPage).not.toHaveBeenCalled();
    expect(designService.createVersion).not.toHaveBeenCalled();
    expect(res).toEqual({ designId: 'd3', previewFileId: null, previewUrl: null });
  });

  it('applies ops to the loaded existing document', async () => {
    designService.getDesign.mockResolvedValue({ id: 'd3', doc: makeImageDoc() });
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    await t.execute(
      {
        designId: 'd3',
        ops: [{
          op: 'updateElement',
          outputIndex: 0,
          elementId: 'el-1',
          patch: { text: 'Updated existing text' },
          scope: 'format-only',
        }],
      } as any,
      makeContext() as any
    );

    const payload = designService.updateDesign.mock.calls[0][2];
    expect(payload.doc.outputs[0].children).toHaveLength(1);
    expect(payload.doc.outputs[0].children[0].text).toBe('Updated existing text');
  });

  it('uses the loaded revision when applying agent operations', async () => {
    designService.getDesign.mockResolvedValue({
      id: 'd3',
      doc: makeImageDoc(),
      updatedAt: new Date('2026-12-10T12:00:00.000Z'),
    });
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    await t.execute(
      {
        designId: 'd3',
        ops: [{
          op: 'updateElement',
          outputIndex: 0,
          elementId: 'el-1',
          patch: { text: 'Updated existing text' },
          scope: 'format-only',
        }],
      } as any,
      makeContext() as any
    );

    expect(designService.updateDesign.mock.calls[0][2]).toMatchObject({
      updatedAt: '2026-12-10T12:00:00.000Z',
    });
  });

  it('creates a restore version before overwriting an existing design from a template', async () => {
    designService.instantiateTemplate.mockResolvedValue(makeImageDoc());
    designService.updateDesign.mockResolvedValue({ id: 'd3' });

    const t = tool.run();
    await t.execute({ designId: 'd3', templateId: 't1' } as any, makeContext() as any);

    expect(designService.createVersion).toHaveBeenCalledWith('org-1', 'user-1', 'd3', {
      auto: true,
      previewDataUrl: undefined,
    });
    expect(designService.createVersion.mock.invocationCallOrder[0]).toBeLessThan(
      designService.updateDesign.mock.invocationCallOrder[0]
    );
  });

  it('returns not found without persisting when the existing design is unavailable', async () => {
    designService.getDesign.mockResolvedValue(null);

    const t = tool.run();
    const res = await t.execute(
      { name: 'Renamed', designId: 'missing' } as any,
      makeContext() as any
    );

    expect(res).toEqual(expect.objectContaining({ error: 'Design not found', code: 404 }));
    expect(designService.updateDesign).not.toHaveBeenCalled();
    expect(designService.createDesign).not.toHaveBeenCalled();
  });

  it('returns not found before rendering or saving a preview for a missing design with a doc', async () => {
    designService.getDesign.mockResolvedValue(null);

    const t = tool.run();
    const res = await t.execute(
      { designId: 'missing', doc: makeImageDoc() } as any,
      makeContext() as any
    );

    expect(res).toEqual(expect.objectContaining({ error: 'Design not found', code: 404 }));
    expect(designRenderService.renderPage).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
    expect(designService.updateDesign).not.toHaveBeenCalled();
  });

  it('does not null out previewFileId when updating a video-mode design', async () => {
    designService.updateDesign.mockResolvedValue({ id: 'd5' });

    const t = tool.run();
    await t.execute({ designId: 'd5', doc: makeVideoDoc() } as any, makeContext() as any);

    const payload = designService.updateDesign.mock.calls[0][2];
    expect(payload).not.toHaveProperty('previewFileId');
  });

  it('skips preview for video-mode docs and returns null preview fields', async () => {
    designService.createDesign.mockResolvedValue({ id: 'd4' });

    const t = tool.run();
    const res = await t.execute({ name: 'Video', doc: makeVideoDoc() } as any, makeContext() as any);

    expect(designRenderService.renderPage).not.toHaveBeenCalled();
    expect(res).toEqual({ designId: 'd4', previewFileId: null, previewUrl: null });
  });

  it('returns a structured error when rendering fails', async () => {
    designRenderService.renderPage.mockRejectedValue(new HttpException('Render failed', 500));

    const t = tool.run();
    const res = await t.execute({ name: 'Bad', doc: makeImageDoc() } as any, makeContext() as any);

    expect(res).toEqual(expect.objectContaining({ error: 'Render failed', code: 500 }));
    expect(res.designId).toBeUndefined();
  });

  it('returns MISSING_USER when user context is absent', async () => {
    const t = tool.run();
    const res = await t.execute(
      { name: 'No user', doc: makeImageDoc() } as any,
      {
        requestContext: {
          get: (key: string) => {
            if (key === 'organization') return JSON.stringify({ id: 'org-1' });
            if (key === 'access') return JSON.stringify({ mode: 'user', permissions: FULL_PERMISSIONS });
            return undefined;
          },
        },
      } as any
    );

    expect(res).toEqual({ error: 'User context missing', code: 'MISSING_USER' });
  });

  it('denies write in headless mode (returns structured error, no persist)', async () => {
    const t = tool.run();
    const res = await t.execute(
      { name: 'Denied', doc: makeImageDoc() } as any,
      makeContext({ mode: 'headless' }) as any
    );

    expect(res.error).toMatch(/headless runs are read-only/);
    expect(designService.createDesign).not.toHaveBeenCalled();
  });

  it('denies write for an mcp token lacking mcp:posts:write', async () => {
    const t = tool.run();
    const res = await t.execute(
      { name: 'Denied', doc: makeImageDoc() } as any,
      makeContext({ mode: 'mcp', scopes: ['mcp:read'] }) as any
    );

    expect(res.error).toMatch(/mcp:posts:write scope required/);
    expect(designService.createDesign).not.toHaveBeenCalled();
  });

  it('returns a quota error without writing or saving when storage is over quota', async () => {
    storageService.assertWithinQuota.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402)
    );

    const t = tool.run();
    const res = await t.execute({ name: 'Too big', doc: makeImageDoc() } as any, makeContext() as any);

    expect(res).toEqual({ error: 'Hosted storage limit reached', code: 402 });
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(fileService.saveFile).not.toHaveBeenCalled();
    expect(designService.createDesign).not.toHaveBeenCalled();
  });
});
