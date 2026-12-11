import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { DesignerDesignTool } from '../designer.design.tool';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';

const org = makeOrganization();
const user = makeUser();
const previewBytes = Buffer.from('rendered-preview');

const makeTool = () => {
  const writeBuffer = vi.fn().mockResolvedValue('/uploads/org/preview.png');
  const removeFile = vi.fn().mockResolvedValue(undefined);
  const assertWithinQuota = vi.fn().mockResolvedValue(undefined);
  const storageService = {
    assertWithinQuota,
    getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
  };
  const saveFile = vi.fn().mockResolvedValue({
    id: 'preview-1',
    path: '/uploads/org/preview.png',
  });
  const designerDocService = {
    validateStrict: vi.fn((doc) => doc),
    applyOps: vi.fn((doc) => doc),
    assignIdsAndNormalize: vi.fn((doc) => doc),
  };
  const designService = {
    instantiateTemplate: vi.fn(),
    updateDesign: vi.fn(),
    createDesign: vi.fn().mockResolvedValue({ id: 'design-1' }),
  };
  const designRenderService = {
    renderPage: vi.fn().mockResolvedValue(previewBytes),
  };
  const tool = new DesignerDesignTool(
    designerDocService as any,
    designService as any,
    designRenderService as any,
    storageService as any,
    { saveFile } as any,
  );
  return { tool, storageService, saveFile, writeBuffer, assertWithinQuota, removeFile, designService, designRenderService };
};

describe('DesignerDesignTool preview quota', () => {
  it('meters the rendered preview bytes on the saved row', async () => {
    const { tool, saveFile, assertWithinQuota, writeBuffer } = makeTool();

    await expect(
      executeTool(tool, {
        inputData: { name: 'Test design' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).resolves.toMatchObject({ designId: 'design-1', previewFileId: 'preview-1' });

    expect(writeBuffer).toHaveBeenCalledWith(previewBytes, 'image/png');
    expect(assertWithinQuota).toHaveBeenCalledWith(org.id, previewBytes.length);
    expect(saveFile.mock.calls[0][5]).toBe(previewBytes.length);
  });

  it('rejects an over-quota preview before writing or saving it', async () => {
    const { tool, saveFile, assertWithinQuota, writeBuffer } = makeTool();
    assertWithinQuota.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402),
    );

    await expect(
      executeTool(tool, {
        inputData: { name: 'Test design' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).resolves.toMatchObject({ error: 'Hosted storage limit reached', code: 402 });

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('removes the stored preview when the post-write save fails', async () => {
    const { tool, saveFile, removeFile, designService } = makeTool();
    saveFile.mockRejectedValueOnce(
      new HttpException('Hosted storage limit reached', 402),
    );

    await expect(
      executeTool(tool, {
        inputData: { name: 'Test design' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).resolves.toMatchObject({ error: 'Hosted storage limit reached', code: 402 });

    expect(removeFile).toHaveBeenCalledWith('/uploads/org/preview.png');
    expect(designService.createDesign).not.toHaveBeenCalled();
  });
});
