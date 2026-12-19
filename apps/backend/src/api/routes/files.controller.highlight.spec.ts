import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { FilesController } from './files.controller';

// Wire the real controller and the real file service to a fake repository so a
// positional-argument mistake cannot hide behind a mocked service. The listing
// signature is long and mostly optional: `highlight` must reach the repository
// in the highlight slot while the AI-designer inclusion flag stays undefined.
describe('FilesController ?highlight wiring', () => {
  it('passes the id to the repository highlight slot, not the designer flag', async () => {
    const repository = {
      getFiles: vi.fn().mockResolvedValue({ pages: 0, results: [] }),
    };
    const service = new FileService(repository as any, {} as any);
    const controller = new FilesController(
      service,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await controller.getFiles({ id: 'org-1' } as any, {
      page: 1,
      folderId: 'folder-1',
      highlight: 'file-1',
    } as any);

    expect(repository.getFiles).toHaveBeenCalledWith(
      'org-1',
      1,
      undefined,
      'folder-1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // AI-designer inclusion.
      undefined,
      // Highlight.
      'file-1',
    );
  });
});
