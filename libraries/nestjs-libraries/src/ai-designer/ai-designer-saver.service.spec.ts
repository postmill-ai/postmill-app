import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiDesignerSaverService } from './ai-designer-saver.service';

const makeDoc = () =>
  ({
    mode: 'image',
    outputs: [
      {
        id: 'o1',
        formatId: 'ig-post',
        name: 'IG',
        width: 1080,
        height: 1080,
        background: '#ffffff',
        children: [],
      },
    ],
  } as any);

const makePagesDoc = (pageCount: number) =>
  ({
    mode: 'image',
    outputs: Array.from({ length: pageCount }, (_, index) => ({
      id: `o${index + 1}`,
      formatId: `page-${index + 1}`,
      name: `Page ${index + 1}`,
      width: 1080,
      height: 1080,
      background: '#ffffff',
      children: [],
    })),
  } as any);

describe('AiDesignerSaverService file naming', () => {
  let renderService: {
    renderAllPages: ReturnType<typeof vi.fn>;
    renderContactSheet: ReturnType<typeof vi.fn>;
    auditTextContrast: ReturnType<typeof vi.fn>;
    auditTextCollisions: ReturnType<typeof vi.fn>;
    auditImageryVisibility: ReturnType<typeof vi.fn>;
    docHasTextOverImagery: ReturnType<typeof vi.fn>;
  };
  let adapter: {
    writeBuffer: ReturnType<typeof vi.fn>;
    removeFile: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
  };
  let storageService: {
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
    assertWithinQuota: ReturnType<typeof vi.fn>;
    resolveAdapterForFolderWithConfigId: ReturnType<typeof vi.fn>;
    resolveStorageConfigIdForFolder: ReturnType<typeof vi.fn>;
  };
  let fileService: {
    saveGeneratedMedia: ReturnType<typeof vi.fn>;
    findAiDesignerDeliveryPreviews: ReturnType<typeof vi.fn>;
    softDelete: ReturnType<typeof vi.fn>;
  };
  let designService: {
    createDesign: ReturnType<typeof vi.fn>;
    updateDesign: ReturnType<typeof vi.fn>;
    getDesign: ReturnType<typeof vi.fn>;
  };
  let service: AiDesignerSaverService;

  const savedNames = () =>
    fileService.saveGeneratedMedia.mock.calls.map(([, data]) => data.name);

  beforeEach(() => {
    renderService = {
      renderAllPages: vi.fn(async () => [Buffer.from('page')]),
      renderContactSheet: vi.fn(async () => Buffer.from('sheet')),
      auditTextContrast: vi.fn(async () => []),
      auditTextCollisions: vi.fn(async () => []),
      auditImageryVisibility: vi.fn(async () => []),
      docHasTextOverImagery: vi.fn(() => false),
    };
    adapter = {
      writeBuffer: vi.fn(async () => '/uploads/render.png'),
      removeFile: vi.fn(async () => undefined),
      readFile: vi.fn(async () => Buffer.alloc(64, 3)),
    };
    storageService = {
      getLocalAdapterForOrg: vi.fn(async () => adapter),
      assertWithinQuota: vi.fn(async () => undefined),
      resolveAdapterForFolderWithConfigId: vi.fn(async () => ({
        adapter,
        configId: null,
      })),
      resolveStorageConfigIdForFolder: vi.fn(async () => null),
    };
    fileService = {
      saveGeneratedMedia: vi.fn(async (_org: string, data: { path: string }) => ({
        id: 'file-1',
        path: data.path,
      })),
      findAiDesignerDeliveryPreviews: vi.fn(async () => []),
      softDelete: vi.fn(async () => undefined),
    };
    designService = {
      createDesign: vi.fn(async () => ({ id: 'design-1' })),
      updateDesign: vi.fn(async () => undefined),
      getDesign: vi.fn(async () => null),
    };
    service = new AiDesignerSaverService(
      renderService as any,
      storageService as any,
      fileService as any,
      designService as any
    );
  });

  it('uses the caller-supplied name as the full base (variantId is not re-appended)', async () => {
    // The initial-pipeline shape: the name already embeds the variantId.
    await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    // Old behavior doubled the id: `announcement-v1-v1-ig-post.png`.
    expect(savedNames()).toEqual(['announcement-v1-ig-post.png']);
  });

  it('keeps critic auto-fix re-renders on a single clean `-revised` base', async () => {
    // The conductor re-renders the SAME design with `<base>-revised` — the
    // saver must not append the `…-revised` variantId a second time.
    await service.updateDesign('org1', 'design-1', 'v1-revised', makeDoc(), {
      name: 'announcement-v1-revised',
    });

    // Old behavior compounded: `announcement-v1-revised-v1-revised-ig-post.png`.
    expect(savedNames()).toEqual(['announcement-v1-revised-ig-post.png']);
    for (const name of savedNames()) {
      expect(name).not.toMatch(/revised.*revised/);
    }
  });

  it('gives a chat revision one clean `ai-design-revised-<ts>` base (no revised-revised)', async () => {
    await service.saveDesign('org1', 'user1', 'revised-1785423665631', makeDoc(), {
      name: 'ai-design-revised-1785423665631',
    });

    // Old behavior nested the marker: `ai-design-revised-revised-<ts>-…`.
    expect(savedNames()).toEqual([
      'ai-design-revised-1785423665631-ig-post.png',
    ]);
    for (const name of savedNames()) {
      expect(name).not.toContain('revised-revised');
    }
  });

  it('falls back to the `ai-design` base when no name is supplied', async () => {
    await service.saveDesign('org1', 'user1', 'v1', makeDoc());

    expect(savedNames()).toEqual(['ai-design-ig-post.png']);
  });

  it('keeps the contact sheet in memory — a data URI for the critic, never storage and never a File row', async () => {
    const result = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    // The critic still gets an image it can inline…
    expect(result.contactSheetUrl).toMatch(/^data:image\/png;base64,/);
    // …but the sheet is not written to storage at all (the only writeBuffer
    // call is the one page) and no File row names it.
    expect(adapter.writeBuffer).toHaveBeenCalledTimes(1);
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(1);
    expect(savedNames().some((name) => name.includes('contact-sheet'))).toBe(
      false
    );
    expect(result).not.toHaveProperty('contactSheetFileId');
  });

  it('skips the backdrop render when no text can sit over imagery', async () => {
    await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    // One composite render only — the hideText pass would be a second call.
    expect(renderService.renderAllPages).toHaveBeenCalledTimes(1);
    expect(renderService.auditTextContrast).not.toHaveBeenCalled();
  });

  it('renders the backdrop when text CAN sit over imagery', async () => {
    renderService.docHasTextOverImagery.mockReturnValue(true);
    await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    expect(renderService.renderAllPages).toHaveBeenCalledTimes(2);
    expect(renderService.renderAllPages.mock.calls[1][1]).toEqual(
      expect.objectContaining({ hideText: true })
    );
    expect(renderService.auditTextContrast).toHaveBeenCalledTimes(1);
  });

  it('merges violations from all three audits into contrastViolations', async () => {
    renderService.docHasTextOverImagery.mockReturnValue(true);
    const contrast = {
      outputIndex: 0,
      elementId: 't1',
      fill: '#FFFFFF',
      ratio: 1.4,
      backdropLuma: 0.9,
      reason: 'contrast',
    };
    const overlap = {
      outputIndex: 0,
      elementId: 't2',
      otherElementId: 't3',
      fill: '',
      ratio: 0,
      backdropLuma: 0,
      reason: 'overlap',
      message: 'painted ink of "t2" overlaps "t3"',
    };
    const washedOut = {
      outputIndex: 0,
      elementId: 'bg',
      fill: '',
      ratio: 0,
      backdropLuma: 0.97,
      reason: 'washed-out',
      message: 'declared imagery ("background image") is nearly invisible',
    };
    renderService.auditTextContrast.mockResolvedValue([contrast]);
    renderService.auditTextCollisions.mockResolvedValue([overlap]);
    renderService.auditImageryVisibility.mockResolvedValue([washedOut]);

    const result = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    expect(result.contrastViolations).toEqual([contrast, overlap, washedOut]);
    // The imagery audit reuses the saver's already-rendered composites.
    expect(renderService.auditImageryVisibility.mock.calls[0][1]).toEqual([
      Buffer.from('page'),
    ]);
  });

  it('one audit blowing up neither blocks the save nor discards the others', async () => {
    renderService.docHasTextOverImagery.mockReturnValue(true);
    renderService.auditTextContrast.mockRejectedValue(new Error('boom'));
    const overlap = {
      outputIndex: 0,
      elementId: 't2',
      fill: '',
      ratio: 0,
      backdropLuma: 0,
      reason: 'overlap',
    };
    renderService.auditTextCollisions.mockResolvedValue([overlap]);

    const result = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    expect(result.designId).toBe('design-1');
    expect(result.contrastViolations).toEqual([overlap]);
  });

  it('omits contrastViolations entirely when every audit is clean', async () => {
    const result = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
    });

    expect(result).not.toHaveProperty('contrastViolations');
  });

  it('renders a VIDEO doc through the t=0 poster projection (video outputs become image outputs)', async () => {
    const videoDoc = {
      version: 8,
      mode: 'video',
      outputs: [
        {
          id: 'out-v1',
          formatId: 'reels',
          name: 'Reels',
          width: 1080,
          height: 1920,
          fps: 30,
          durationMs: 10000,
          tracks: [
            {
              id: 'trk-text',
              type: 'text',
              clips: [
                {
                  id: 'clip-1',
                  startMs: 0,
                  endMs: 10000,
                  text: 'Headline',
                  x: 40,
                  y: 200,
                  width: 1000,
                  height: 200,
                  fontSize: 96,
                },
              ],
            },
          ],
        },
      ],
    } as any;

    const result = await service.saveDesign('org1', 'user1', 'v1', videoDoc, {
      name: 'announcement-v1',
    });

    // renderPage rejects video outputs — the saver must have projected the
    // doc, so the renderer only ever sees image outputs…
    const renderedDoc = renderService.renderAllPages.mock.calls[0][0] as any;
    expect('children' in renderedDoc.outputs[0]).toBe(true);
    expect(renderedDoc.outputs[0].children[0]).toMatchObject({
      id: 'clip-1',
      type: 'text',
      text: 'Headline',
    });
    // …while the PERSISTED doc stays the video doc.
    expect(designService.createDesign.mock.calls[0][2].doc.mode).toBe('video');
    // The preview is still named after the video output's format.
    expect(result.outputPreviews[0].formatId).toBe('reels');
    const sheetDoc = renderService.renderContactSheet.mock.calls[0][0] as any;
    expect('children' in sheetDoc.outputs[0]).toBe(true);
  });
});

describe('AiDesignerSaverService deferred preview registration', () => {
  let renderService: any;
  let adapter: {
    writeBuffer: ReturnType<typeof vi.fn>;
    removeFile: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
  };
  let storageService: {
    getLocalAdapterForOrg: ReturnType<typeof vi.fn>;
    assertWithinQuota: ReturnType<typeof vi.fn>;
    resolveAdapterForFolderWithConfigId: ReturnType<typeof vi.fn>;
    resolveStorageConfigIdForFolder: ReturnType<typeof vi.fn>;
  };
  let fileService: {
    saveGeneratedMedia: ReturnType<typeof vi.fn>;
    findAiDesignerDeliveryPreviews: ReturnType<typeof vi.fn>;
    softDelete: ReturnType<typeof vi.fn>;
  };
  let designService: {
    createDesign: ReturnType<typeof vi.fn>;
    updateDesign: ReturnType<typeof vi.fn>;
    getDesign: ReturnType<typeof vi.fn>;
    deleteDesign: ReturnType<typeof vi.fn>;
  };
  let service: AiDesignerSaverService;

  beforeEach(() => {
    renderService = {
      renderAllPages: vi.fn(async () => [Buffer.from('page')]),
      renderContactSheet: vi.fn(async () => Buffer.from('sheet')),
      auditTextContrast: vi.fn(async () => []),
      auditTextCollisions: vi.fn(async () => []),
      auditImageryVisibility: vi.fn(async () => []),
      docHasTextOverImagery: vi.fn(() => false),
    };
    adapter = {
      writeBuffer: vi
        .fn()
        .mockResolvedValueOnce('/uploads/pass-1.png')
        .mockResolvedValueOnce('/uploads/pass-2.png')
        .mockResolvedValue('/uploads/pass-n.png'),
      removeFile: vi.fn(async () => undefined),
      // Safety-net read when a delivered preview was not written by this
      // saver instance (see `_deliveredPreviewSize`).
      readFile: vi.fn(async () => Buffer.alloc(64, 3)),
    };
    storageService = {
      getLocalAdapterForOrg: vi.fn(async () => adapter),
      assertWithinQuota: vi.fn(async () => undefined),
      resolveAdapterForFolderWithConfigId: vi.fn(async () => ({
        adapter,
        configId: null,
      })),
      resolveStorageConfigIdForFolder: vi.fn(async () => null),
    };
    fileService = {
      saveGeneratedMedia: vi.fn(async (_org: string, data: { path: string }) => ({
        id: `file-for-${data.path}`,
        path: data.path,
      })),
      findAiDesignerDeliveryPreviews: vi.fn(async () => []),
      softDelete: vi.fn(async () => undefined),
    };
    designService = {
      createDesign: vi.fn(async () => ({ id: 'design-1' })),
      updateDesign: vi.fn(async () => undefined),
      getDesign: vi.fn(async () => null),
      deleteDesign: vi.fn(async () => undefined),
    };
    service = new AiDesignerSaverService(
      renderService as any,
      storageService as any,
      fileService as any,
      designService as any
    );
  });

  it('registers no File rows on intermediate QC saves, then mints them once at delivery', async () => {
    // The QC loop: save + fix pass, both unregistered.
    const saved = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
      registerPreviews: false,
    });
    const revised = await service.updateDesign(
      'org1',
      saved.designId,
      'v1-revised',
      makeDoc(),
      { name: 'announcement-v1', registerPreviews: false }
    );

    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    // Previews stay reachable (critic + progressive preview) with no fileId.
    expect(revised.outputPreviews[0].url).toBe('/uploads/pass-2.png');
    expect(revised.outputPreviews[0].fileId).toBe('');
    // The design row never points at a non-existent File mid-loop.
    expect(designService.updateDesign).not.toHaveBeenCalledWith(
      'org1',
      'design-1',
      expect.objectContaining({ previewFileId: expect.anything() })
    );

    // Delivery: the rows are minted from the buffers the last pass wrote —
    // no re-render — and the design preview lands on the first page.
    const registered = await service.registerPreviews(
      'org1',
      saved.designId,
      revised,
      { name: 'announcement-v1' }
    );
    expect(renderService.renderAllPages).toHaveBeenCalledTimes(2); // the two saves
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(1);
    expect(registered[0].fileId).toBe('file-for-/uploads/pass-2.png');
    expect(registered[0].url).toBe('/uploads/pass-2.png');
    expect(designService.updateDesign).toHaveBeenCalledWith('org1', 'design-1', {
      previewFileId: 'file-for-/uploads/pass-2.png',
    });
  });

  it('meters every delivered page with its rendered PNG byte size', async () => {
    const pages = [Buffer.from('page-one-bytes'), Buffer.from('page-two')];
    renderService.renderAllPages.mockResolvedValue(pages);
    const doc = makeDoc();
    doc.outputs.push({
      ...doc.outputs[0],
      id: 'o2',
      formatId: 'story',
    });

    const saved = await service.saveDesign('org1', 'user1', 'v1', doc, {
      name: 'announcement-v1',
      registerPreviews: false,
    });
    // No quota-counted row until delivery.
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();

    const registered = await service.registerPreviews(
      'org1',
      saved.designId,
      saved,
      { name: 'announcement-v1' }
    );

    // The deferred insert must carry the buffer size: without it the File
    // row is minted with 0 and hosted usage never counts the delivery.
    expect(
      fileService.saveGeneratedMedia.mock.calls.map(([, data]) => data.fileSize)
    ).toEqual(pages.map((page) => page.length));
    expect(registered.map((preview) => preview.fileSize)).toEqual(
      pages.map((page) => page.length)
    );
  });

  it('deletes the superseded buffer set on each intermediate save, but never the delivered one', async () => {
    const saved = await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      registerPreviews: false,
    });
    expect(adapter.removeFile).not.toHaveBeenCalled();

    const revised = await service.updateDesign(
      'org1',
      saved.designId,
      'v1-revised',
      makeDoc(),
      { registerPreviews: false }
    );
    // The first pass's buffer is trash once the second is written.
    expect(adapter.removeFile).toHaveBeenCalledTimes(1);
    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/pass-1.png');

    await service.registerPreviews('org1', saved.designId, revised, {});
    // Registration hands the final set to the File library — a later
    // intermediate save (a revise cycle reusing the row) must not delete it.
    adapter.removeFile.mockClear();
    await service.updateDesign('org1', saved.designId, 'v1-r2', makeDoc(), {
      registerPreviews: false,
    });
    expect(adapter.removeFile).not.toHaveBeenCalledWith('/uploads/pass-2.png');
  });

  it('stamps every delivered page so a later registration can find the whole set', async () => {
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
    ]);
    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { registerPreviews: false }
    );

    await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
    });

    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(2);
    expect(
      fileService.saveGeneratedMedia.mock.calls.map(([, data]) => data.metadata)
    ).toEqual([
      { aiDesignerDelivery: 'preview', designId: 'design-1', pageIndex: 0 },
      { aiDesignerDelivery: 'preview', designId: 'design-1', pageIndex: 1 },
    ]);
  });

  it('retires every page of the previous delivery when a design is revised', async () => {
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
    ]);
    let written = 0;
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer.mockImplementation(
      async () => `/uploads/render-${++written}.png`
    );

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { registerPreviews: false }
    );
    const first = await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
    });
    expect(first.map((preview) => preview.fileId)).toEqual([
      'file-for-/uploads/render-1.png',
      'file-for-/uploads/render-2.png',
    ]);

    // The previous registration's rows are what the repository will return to
    // the revision — page 1 AND page 2.
    fileService.findAiDesignerDeliveryPreviews.mockResolvedValue([
      { id: first[0].fileId, path: first[0].url },
      { id: first[1].fileId, path: first[1].url },
    ]);
    adapter.removeFile.mockClear();
    fileService.softDelete.mockClear();
    designService.updateDesign.mockClear();

    const revised = await service.updateDesign(
      'org1',
      saved.designId,
      'revised-1',
      makePagesDoc(2),
      { name: 'announcement-v1-revised', registerPreviews: false }
    );
    const second = await service.registerPreviews(
      'org1',
      saved.designId,
      revised,
      { name: 'announcement-v1-revised' }
    );

    // A fresh row per page, and the design points at page 1 of the new set.
    expect(second.map((preview) => preview.fileId)).toEqual([
      'file-for-/uploads/render-3.png',
      'file-for-/uploads/render-4.png',
    ]);
    expect(designService.updateDesign).toHaveBeenLastCalledWith(
      'org1',
      'design-1',
      { previewFileId: 'file-for-/uploads/render-3.png' }
    );

    // Both superseded rows are retired — the old page-2 row is not left live
    // in Files or in the usage meter. The objects stay because the delivered
    // URLs are embedded in the persisted delivery message.
    expect(fileService.softDelete.mock.calls).toEqual([
      ['file-for-/uploads/render-1.png', 'org1'],
      ['file-for-/uploads/render-2.png', 'org1'],
    ]);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('retires pages the revised design no longer has', async () => {
    let written = 0;
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer.mockImplementation(
      async () => `/uploads/render-${++written}.png`
    );
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
      Buffer.from('page-3'),
    ]);
    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(3),
      { registerPreviews: false }
    );
    const first = await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
    });
    fileService.findAiDesignerDeliveryPreviews.mockResolvedValue(
      first.map((preview) => ({ id: preview.fileId, path: preview.url }))
    );
    fileService.softDelete.mockClear();
    adapter.removeFile.mockClear();

    // The revision collapses three pages down to one.
    renderService.renderAllPages.mockResolvedValue([Buffer.from('page-1')]);
    const revised = await service.updateDesign(
      'org1',
      saved.designId,
      'revised-1',
      makePagesDoc(1),
      { name: 'announcement-v1-revised', registerPreviews: false }
    );
    const second = await service.registerPreviews(
      'org1',
      saved.designId,
      revised,
      { name: 'announcement-v1-revised' }
    );

    expect(second).toHaveLength(1);
    expect(fileService.softDelete).toHaveBeenCalledTimes(3);
    expect(fileService.softDelete.mock.calls).toEqual([
      ['file-for-/uploads/render-1.png', 'org1'],
      ['file-for-/uploads/render-2.png', 'org1'],
      ['file-for-/uploads/render-3.png', 'org1'],
    ]);
  });

  it('keeps the previous delivery when a re-registration fails part-way', async () => {
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
    ]);
    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { registerPreviews: false }
    );
    const first = await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
    });
    fileService.findAiDesignerDeliveryPreviews.mockResolvedValue(
      first.map((preview) => ({ id: preview.fileId, path: preview.url }))
    );
    fileService.softDelete.mockClear();
    adapter.removeFile.mockClear();

    // Page 1's new row is minted, page 2's insert (quota, storage, …) throws.
    fileService.saveGeneratedMedia
      .mockImplementationOnce(async (_org: string, data: { path: string }) => ({
        id: `new-for-${data.path}`,
        path: data.path,
      }))
      .mockImplementationOnce(async () => {
        throw new Error('quota exceeded');
      });

    await expect(
      service.registerPreviews('org1', saved.designId, saved, {
        name: 'announcement-v1-revised',
      })
    ).rejects.toThrow('quota exceeded');

    // The partial new row is rolled back; the committed delivery is untouched,
    // so the design still has one complete current set.
    expect(fileService.softDelete.mock.calls).toEqual([
      ['new-for-/uploads/pass-1.png', 'org1'],
    ]);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('retires the superseded design pages when a chat revision registers a new design', async () => {
    // A chat revision creates a NEW Design row; the rows to retire belong to
    // the design it replaced, not to the row being registered.
    fileService.findAiDesignerDeliveryPreviews.mockImplementation(
      async (_org: string, designId: string) =>
        designId === 'design-old'
          ? [
              { id: 'old-page-1', path: '/uploads/old-page-1.png' },
              { id: 'old-page-2', path: '/uploads/old-page-2.png' },
            ]
          : []
    );
    designService.getDesign.mockResolvedValue({
      id: 'design-old',
      previewFileId: 'old-page-1',
    });

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'revised-1',
      makeDoc(),
      { name: 'ai-design-revised-1', registerPreviews: false }
    );
    const registered = await service.registerPreviews(
      'org1',
      saved.designId,
      saved,
      {
        name: 'ai-design-revised-1',
        supersedesDesignId: 'design-old',
      }
    );

    expect(
      fileService.findAiDesignerDeliveryPreviews.mock.calls.map(
        ([, designId]) => designId
      )
    ).toEqual(['design-1', 'design-old']);
    // The replaced design's page-1 row is its live gallery card, so it is NOT
    // retired (KAN-2104 review): a soft-deleted row would be hard-deleted by
    // retention and the FK would blank `previewFileId`.
    expect(fileService.softDelete.mock.calls).toEqual([
      ['old-page-2', 'org1'],
    ]);
    expect(fileService.softDelete).not.toHaveBeenCalledWith(
      'old-page-1',
      'org1'
    );
    // …while their objects stay: the superseded design's card and the
    // persisted delivery message still reference those URLs.
    expect(adapter.removeFile).not.toHaveBeenCalled();
    expect(designService.updateDesign).toHaveBeenCalledWith(
      'org1',
      'design-1',
      { previewFileId: registered[0].fileId }
    );
  });

  it('keeps the replaced design preview pointer resolvable across a chat revision', async () => {
    // The replaced design stays in My Designs, so its page-1 `previewFileId`
    // row must survive the revision's retirement sweep (KAN-2104 review).
    fileService.findAiDesignerDeliveryPreviews.mockImplementation(
      async (_org: string, designId: string) =>
        designId === 'design-old'
          ? [
              { id: 'old-page-1', path: '/uploads/old-page-1.png' },
              { id: 'old-page-2', path: '/uploads/old-page-2.png' },
              { id: 'old-page-3', path: '/uploads/old-page-3.png' },
            ]
          : [{ id: 'own-old-page-1', path: '/uploads/own-old-page-1.png' }]
    );
    designService.getDesign.mockResolvedValue({
      id: 'design-old',
      previewFileId: 'old-page-2',
    });

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'revised-1',
      makeDoc(),
      { name: 'ai-design-revised-1', registerPreviews: false }
    );
    await service.registerPreviews('org1', saved.designId, saved, {
      name: 'ai-design-revised-1',
      supersedesDesignId: 'design-old',
    });

    // The replaced design keeps exactly the row its pointer references; its
    // other pages and every one of the revised design's own old rows retire.
    expect(fileService.softDelete.mock.calls).toEqual([
      ['own-old-page-1', 'org1'],
      ['old-page-1', 'org1'],
      ['old-page-3', 'org1'],
    ]);
  });

  it('records each delivered page’s own byte size on its File row', async () => {
    // Two pages of different sizes. Delivery used to register rows from the
    // already-written objects with no size, so every row stored 0 and escaped
    // the org's usage/quota meter (KAN-1678).
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(512, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-0.png')
      .mockResolvedValueOnce('/uploads/page-1.png');

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', registerPreviews: false }
    );
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();

    await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
    });

    expect(
      fileService.saveGeneratedMedia.mock.calls.map(([, data]) => data.fileSize)
    ).toEqual([4096, 512]);
  });

  it('gates the whole page set before the first storage write and keeps the per-page backstop', async () => {
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-0.png')
      .mockResolvedValueOnce('/uploads/page-1.png');

    await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', registerPreviews: false }
    );

    // Aggregate set first, then the per-page backstop before each write.
    expect(storageService.assertWithinQuota.mock.calls).toEqual([
      ['org1', 6144, null],
      ['org1', 4096, null],
      ['org1', 2048, null],
    ]);
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[0]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[0]);
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[1]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[0]);
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[2]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[1]);
  });

  it('rejects an over-quota multi-page set before writing any object or creating the design row', async () => {
    // Remaining 6,000 bytes; pages 4,096 + 2,048 each fit alone but the set
    // does not. Each per-page check used to pass and write both pages; then
    // registration minted page 1 and threw 402 on page 2 (KAN-1678 review).
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    storageService.assertWithinQuota.mockImplementation(
      async (_org: string, bytes: number) => {
        if (bytes > 6000) {
          throw new HttpException('Hosted storage limit reached.', 402);
        }
      }
    );

    await expect(
      service.saveDesign(
        'org1',
        'user1',
        'v1',
        makePagesDoc(2),
        { name: 'announcement-v1', registerPreviews: false }
      )
    ).rejects.toMatchObject({ status: 402 });
    expect(adapter.writeBuffer).not.toHaveBeenCalled();
    expect(designService.createDesign).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('passes the BYO destination config to render and write quota checks and saved rows', async () => {
    // KAN-2293: an entitled BYO folder at the hosted cap must not be refused.
    // Every hosted-meter gate and the File row must know the destination config,
    // otherwise the hosted cap applies to bytes that land in the org's bucket.
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-0.png')
      .mockResolvedValueOnce('/uploads/page-1.png');
    storageService.resolveAdapterForFolderWithConfigId.mockResolvedValue({
      adapter,
      configId: 'byo-config',
    });
    storageService.resolveStorageConfigIdForFolder.mockResolvedValue(
      'byo-config'
    );
    storageService.assertWithinQuota.mockImplementation(
      async (_org: string, _bytes: number, configId?: string | null) => {
        if (configId !== 'byo-config') {
          throw new HttpException('Hosted storage limit reached.', 402);
        }
      }
    );

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', saveFolderId: 'folder-byo' }
    );

    expect(saved.designId).toBe('design-1');
    expect(storageService.resolveStorageConfigIdForFolder).toHaveBeenCalledWith(
      'folder-byo',
      'org1',
      { forWrite: true }
    );
    expect(storageService.resolveAdapterForFolderWithConfigId).toHaveBeenCalledWith(
      'folder-byo',
      'org1',
      { forWrite: true }
    );
    expect(storageService.assertWithinQuota.mock.calls).toEqual([
      ['org1', 6144, 'byo-config'],
      ['org1', 4096, 'byo-config'],
      ['org1', 2048, 'byo-config'],
    ]);
    expect(
      fileService.saveGeneratedMedia.mock.calls.map(([, data]) => [
        data.storageProviderId,
        data.storageConfigId,
      ])
    ).toEqual([
      ['byo-config', 'byo-config'],
      ['byo-config', 'byo-config'],
    ]);
  });

  it('passes the BYO destination config to deferred registration quota checks and rows', async () => {
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-0.png')
      .mockResolvedValueOnce('/uploads/page-1.png');
    storageService.resolveAdapterForFolderWithConfigId.mockResolvedValue({
      adapter,
      configId: 'byo-config',
    });
    storageService.resolveStorageConfigIdForFolder.mockResolvedValue(
      'byo-config'
    );
    storageService.assertWithinQuota.mockImplementation(
      async (_org: string, _bytes: number, configId?: string | null) => {
        if (configId !== 'byo-config') {
          throw new HttpException('Hosted storage limit reached.', 402);
        }
      }
    );

    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', saveFolderId: 'folder-byo', registerPreviews: false }
    );
    storageService.assertWithinQuota.mockClear();
    fileService.saveGeneratedMedia.mockClear();

    await service.registerPreviews('org1', saved.designId, saved, {
      name: 'announcement-v1',
      saveFolderId: 'folder-byo',
    });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      'org1',
      6144,
      'byo-config'
    );
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledTimes(2);
    for (const [, data] of fileService.saveGeneratedMedia.mock.calls) {
      expect(data.storageProviderId).toBe('byo-config');
      expect(data.storageConfigId).toBe('byo-config');
    }
  });

  it('checks the hosted quota with the page bytes before each storage write', async () => {
    const bytes = Buffer.alloc(2048, 9);
    renderService.renderAllPages.mockResolvedValue([bytes]);

    await service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
      name: 'announcement-v1',
      registerPreviews: false,
    });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      'org1',
      bytes.length,
      null
    );
    expect(
      storageService.assertWithinQuota.mock.invocationCallOrder[0]
    ).toBeLessThan(adapter.writeBuffer.mock.invocationCallOrder[0]);
  });

  it('refuses an over-quota page before writing it', async () => {
    storageService.assertWithinQuota.mockRejectedValue(
      new HttpException('Hosted storage limit reached.', 402)
    );

    await expect(
      service.saveDesign('org1', 'user1', 'v1', makeDoc(), {
        name: 'announcement-v1',
        registerPreviews: false,
      })
    ).rejects.toMatchObject({ status: 402 });
    expect(adapter.writeBuffer).not.toHaveBeenCalled();
    expect(designService.createDesign).not.toHaveBeenCalled();
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('removes written objects and the new design row when a deferred save fails after the gate', async () => {
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
    ]);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-1.png')
      .mockRejectedValueOnce(new Error('storage write failed'));

    await expect(
      service.saveDesign(
        'org1',
        'user1',
        'v1',
        makePagesDoc(2),
        { name: 'announcement-v1', registerPreviews: false }
      )
    ).rejects.toThrow('storage write failed');

    expect(adapter.removeFile).toHaveBeenCalledWith('/uploads/page-1.png');
    expect(designService.deleteDesign).toHaveBeenCalledWith('org1', 'design-1');
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
  });

  it('gates the whole delivered set once in registerPreviews before minting any row', async () => {
    const pages = [Buffer.alloc(4096, 1), Buffer.alloc(2048, 2)];
    renderService.renderAllPages.mockResolvedValue(pages);
    adapter.writeBuffer.mockReset();
    adapter.writeBuffer
      .mockResolvedValueOnce('/uploads/page-0.png')
      .mockResolvedValueOnce('/uploads/page-1.png');
    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', registerPreviews: false }
    );
    storageService.assertWithinQuota.mockClear();
    storageService.assertWithinQuota.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached.', 402)
    );

    await expect(
      service.registerPreviews('org1', saved.designId, saved, {
        name: 'announcement-v1',
      })
    ).rejects.toMatchObject({ status: 402 });

    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      'org1',
      6144,
      null
    );
    expect(fileService.saveGeneratedMedia).not.toHaveBeenCalled();
    expect(fileService.softDelete).not.toHaveBeenCalled();
    expect(designService.updateDesign).not.toHaveBeenCalled();
  });

  it('rolls back every minted delivery row when the design pointer update fails', async () => {
    renderService.renderAllPages.mockResolvedValue([
      Buffer.from('page-1'),
      Buffer.from('page-2'),
    ]);
    const saved = await service.saveDesign(
      'org1',
      'user1',
      'v1',
      makePagesDoc(2),
      { name: 'announcement-v1', registerPreviews: false }
    );
    designService.updateDesign.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.registerPreviews('org1', saved.designId, saved, {
        name: 'announcement-v1',
      })
    ).rejects.toThrow('db down');

    expect(fileService.softDelete.mock.calls).toEqual([
      ['file-for-/uploads/pass-1.png', 'org1'],
      ['file-for-/uploads/pass-2.png', 'org1'],
    ]);
    expect(adapter.removeFile).not.toHaveBeenCalled();
  });

  it('falls back to the stored object size when the write is not tracked', async () => {
    // A preview set this instance did not write (e.g. registration after a
    // restart) still must not land as a 0-byte row.
    const untracked = {
      designId: 'design-other',
      variantId: 'v1',
      outputPreviews: [
        { formatId: 'ig-post', fileId: '', url: '/uploads/untracked.png' },
      ],
    };

    await service.registerPreviews('org1', 'design-other', untracked as any, {
      name: 'announcement-v1',
    });

    expect(adapter.readFile).toHaveBeenCalledWith('/uploads/untracked.png');
    expect(storageService.assertWithinQuota).toHaveBeenCalledWith(
      'org1',
      64,
      null
    );
    expect(fileService.saveGeneratedMedia).toHaveBeenCalledWith(
      'org1',
      expect.objectContaining({ fileSize: 64 })
    );
  });
});
