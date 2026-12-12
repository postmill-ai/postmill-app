import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GenerateImageTool } from '../generate.image.tool';
import { executeTool, makeOrganization, makeUser } from './tool-test.harness';

const org = makeOrganization();
const user = makeUser();
const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

const makeTool = () => {
  const writeBuffer = vi.fn().mockResolvedValue('/uploads/org/generated.png');
  const removeFile = vi.fn().mockResolvedValue(undefined);
  const assertWithinQuota = vi.fn().mockResolvedValue(undefined);
  const storageService = {
    assertWithinQuota,
    getLocalAdapterForOrg: vi.fn().mockResolvedValue({ writeBuffer, removeFile }),
  };
  const saveFile = vi.fn().mockResolvedValue({
    id: 'file-1',
    path: '/uploads/org/generated.png',
  });
  const aiDefaults = {
    textToImage: vi.fn().mockResolvedValue('https://cdn.example.com/generated.png'),
  };
  const tool = new GenerateImageTool(
    aiDefaults as any,
    { saveFile } as any,
    storageService as any,
  );
  return { tool, storageService, saveFile, writeBuffer, removeFile, assertWithinQuota };
};

const stubImage = () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      arrayBuffer: async () =>
        imageBytes.buffer.slice(
          imageBytes.byteOffset,
          imageBytes.byteOffset + imageBytes.byteLength,
        ),
    }),
  );
};

describe('GenerateImageTool storage quota', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('meters the downloaded image bytes on the saved row', async () => {
    stubImage();
    const { tool, saveFile, assertWithinQuota, writeBuffer } = makeTool();

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).resolves.toEqual({ id: 'file-1', path: '/uploads/org/generated.png' });

    expect(assertWithinQuota).toHaveBeenCalledWith(org.id, imageBytes.length);
    expect(writeBuffer).toHaveBeenCalledWith(imageBytes, 'image/png');
    expect(saveFile.mock.calls[0][5]).toBe(imageBytes.length);
  });

  it('rejects an over-quota image before writing or saving it', async () => {
    stubImage();
    const { tool, saveFile, assertWithinQuota, writeBuffer } = makeTool();
    assertWithinQuota.mockRejectedValueOnce(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 }),
    );

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).rejects.toMatchObject({ status: 402 });

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('removes the stored object when the post-write save fails', async () => {
    stubImage();
    const { tool, saveFile, removeFile } = makeTool();
    saveFile.mockRejectedValueOnce(
      Object.assign(new Error('Hosted storage limit reached'), { status: 402 }),
    );

    await expect(
      executeTool(tool, {
        inputData: { prompt: 'a cat' },
        organization: org,
        user,
        access: { mode: 'user' },
      }),
    ).rejects.toMatchObject({ status: 402 });

    expect(removeFile).toHaveBeenCalledWith('/uploads/org/generated.png');
  });
});
