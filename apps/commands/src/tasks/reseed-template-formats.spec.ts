import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReseedTemplateFormats } from './reseed-template-formats';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const withBackupDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'postmill-reseed-spec-'));
  process.env.TEMPLATE_RESEED_BACKUP_DIRECTORY = directory;
  try {
    await run(directory);
  } finally {
    delete process.env.TEMPLATE_RESEED_BACKUP_DIRECTORY;
    await rm(directory, { recursive: true, force: true });
  }
};

const text = (id: string, value: string) => ({
  id, originId: id, type: 'text', text: value, x: 100, y: 100, width: 400, height: 80,
  fontSize: 40, rotation: 0, opacity: 1, locked: false, hidden: false,
});
const output = (id: string, name: string, value: string) => ({
  id, formatId: id, name, width: 1000, height: 1000, background: '#ffffff',
  children: [text(`${id}-text`, value)],
});
const sourceDoc = () => ({
  version: 17,
  mode: 'image' as const,
  outputs: [output('primary', 'Primary', 'Original'), output('secondary', 'Secondary', 'Stale')],
});

const setupRows = (docs: unknown[]) => {
  const rows = docs.map((doc, index) => ({
    id: `template-${index + 1}`,
    name: 'Pastry Green Christmas Special Menu',
    doc,
  }));
  const prisma = {
    designTemplate: {
      findMany: vi.fn().mockResolvedValue(rows),
      update: vi.fn().mockResolvedValue(rows[0]),
    },
  };
  const designerDoc = { validate: vi.fn((doc) => doc) };
  const designService = {
    regenPreviews: vi.fn().mockResolvedValue({ templates: { failed: 0 } }),
  };
  const command = new ReseedTemplateFormats(prisma as never, designerDoc as never, designService as never);
  return { command, prisma, designerDoc, designService, row: rows[0], rows };
};

const setup = (doc: unknown = sourceDoc()) => setupRows([doc]);

describe('ReseedTemplateFormats', () => {
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
  });

  it('validates an exact-name dry run without writing, rendering, or backing up', async () => {
    await withBackupDirectory(async (directory) => {
      const { command, prisma, designerDoc, designService } = setup();
      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1', 'dry-run');

      expect(prisma.designTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          name: 'Pastry Green Christmas Special Menu', deletedAt: null,
          OR: [{ organizationId: 'org-1' }, { isSystem: true, organizationId: null }],
        },
      }));
      expect(designerDoc.validate).toHaveBeenCalledTimes(2);
      expect(prisma.designTemplate.update).not.toHaveBeenCalled();
      expect(designService.regenPreviews).not.toHaveBeenCalled();
      expect(result).toMatchObject({ matched: 1, updated: 0, failed: 0, dryRun: true });
      expect(result.templates[0]).toMatchObject({
        id: 'template-1', status: 'dry-run', outputs: ['Primary', 'Secondary'],
        formatChanges: [
          { name: 'Primary', beforeElements: 1, afterElements: 1, changedElements: 0 },
          { name: 'Secondary', beforeElements: 1, afterElements: 1, changedElements: 1 },
        ],
      });
      expect(result.templates[0].backupPath).toBeUndefined();
      expect(await readdir(directory)).toEqual([]);
      expect(process.exitCode ?? 0).toBe(0);
    });
  });

  it('reports LinkedIn Banner safe-zone findings before reseeding and clears them afterward', async () => {
    await withBackupDirectory(async () => {
      const primary = { ...output('ig-post', 'Primary', 'Original'), contentLinkGroup: 'linked' };
      const stale = text('linkedin-banner-text', 'Stale');
      const secondary = {
        ...output('linkedin-banner', 'LinkedIn Banner', 'Stale'),
        width: 1584,
        height: 396,
        contentLinkGroup: 'linked',
        children: [{ ...stale, originId: 'ig-post-text', x: 100, y: 100 }],
      };
      const { command } = setup({ version: 17, mode: 'image', outputs: [primary, secondary] });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1', 'dry-run');

      expect(result.templates[0].consistency).toEqual({
        before: expect.objectContaining({ safeZoneOverlaps: 1 }),
        after: expect.objectContaining({ safeZoneOverlaps: 0 }),
      });
      expect(result.templates[0].formatChanges?.[0].changedElements).toBe(0);
    });
  });

  it('rebuilds secondary content from the unchanged primary and regenerates its preview', async () => {
    await withBackupDirectory(async () => {
      const { command, prisma, designerDoc, designService } = setup();
      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');
      const regenerated = designerDoc.validate.mock.calls[1][0];

      expect(regenerated.outputs[0]).toEqual(sourceDoc().outputs[0]);
      expect(regenerated.outputs[1]).toMatchObject({ id: 'secondary', name: 'Secondary' });
      expect(regenerated.outputs[1].children[0]).toMatchObject({ text: 'Original' });
      expect(regenerated.outputs[1].children[0].id).not.toBe('primary-text');
      expect(prisma.designTemplate.update).toHaveBeenCalledWith({
        where: { id: 'template-1' }, data: { doc: regenerated },
      });
      expect(designService.regenPreviews).toHaveBeenCalledWith('org-1', {
        templateIds: ['template-1'],
        includeSystemTemplates: true,
      });
      expect(result.templates[0].status).toBe('regenerated');
      expect(process.exitCode ?? 0).toBe(0);
    });
  });

  it('saves the exact old document before updating and logs its backup path', async () => {
    await withBackupDirectory(async (directory) => {
      const { command, prisma, row } = setup();
      const previous = structuredClone(row.doc);
      prisma.designTemplate.update.mockImplementation(async () => {
        expect((await readdir(directory)).some((file) => file.endsWith('.json'))).toBe(true);
        return row;
      });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');
      const backupPath = result.templates[0].backupPath!;

      expect(backupPath).toContain(directory);
      expect(JSON.parse(await readFile(backupPath, 'utf8'))).toEqual({
        id: 'template-1',
        name: 'Pastry Green Christmas Special Menu',
        doc: previous,
      });
      expect(process.exitCode ?? 0).toBe(0);
    });
  });

  it('reports preview failure after a validated document update', async () => {
    await withBackupDirectory(async () => {
      const { command, designService } = setup();
      designService.regenPreviews.mockResolvedValue({ templates: { failed: 1 } });
      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');

      expect(result.updated).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.templates[0].status).toBe('preview-failed');
      expect(result.templates[0].backupPath).toBeDefined();
      expect(process.exitCode).toBe(1);
    });
  });

  it('continues with the remaining templates and exits nonzero when one fails', async () => {
    await withBackupDirectory(async () => {
      const { command, prisma, designerDoc, designService } = setupRows([sourceDoc(), sourceDoc()]);
      designerDoc.validate.mockImplementationOnce(() => {
        throw new Error('invalid template document');
      });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');

      expect(result).toMatchObject({ matched: 2, updated: 1, failed: 1 });
      expect(result.templates.map((template) => template.status)).toEqual(['failed', 'regenerated']);
      expect(prisma.designTemplate.update).toHaveBeenCalledTimes(1);
      expect(prisma.designTemplate.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'template-2' } })
      );
      expect(designService.regenPreviews).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    });
  });

  it('exits nonzero when every selected template fails', async () => {
    await withBackupDirectory(async () => {
      const { command, prisma, designerDoc } = setupRows([sourceDoc(), sourceDoc()]);
      designerDoc.validate.mockImplementation(() => {
        throw new Error('invalid template document');
      });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');

      expect(result).toMatchObject({ matched: 2, updated: 0, failed: 2 });
      expect(result.templates.map((template) => template.status)).toEqual(['failed', 'failed']);
      expect(prisma.designTemplate.update).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  it('exits nonzero when every selected template ends in preview failure', async () => {
    await withBackupDirectory(async () => {
      const { command, designService } = setupRows([sourceDoc(), sourceDoc()]);
      designService.regenPreviews.mockResolvedValue({ templates: { failed: 1 } });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');

      expect(result).toMatchObject({ matched: 2, updated: 2, failed: 2 });
      expect(result.templates.map((template) => template.status)).toEqual([
        'preview-failed',
        'preview-failed',
      ]);
      expect(process.exitCode).toBe(1);
    });
  });

  it('exits nonzero when a dry run finds an invalid template', async () => {
    await withBackupDirectory(async () => {
      const { command, prisma, designerDoc } = setup();
      designerDoc.validate.mockImplementationOnce(() => {
        throw new Error('invalid template document');
      });

      const result = await command.run('Pastry Green Christmas Special Menu', 'org-1', 'dry-run');

      expect(result).toMatchObject({ matched: 1, updated: 0, failed: 1, dryRun: true });
      expect(result.templates[0].status).toBe('failed');
      expect(prisma.designTemplate.update).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });
  });

  it('rejects an unknown mode before querying', async () => {
    const { command, prisma } = setup();
    await expect(command.run('Pastry Green Christmas Special Menu', 'org-1', 'apply')).rejects.toThrow(
      "Mode must be 'dry-run' when provided"
    );
    expect(prisma.designTemplate.findMany).not.toHaveBeenCalled();
  });
});
