import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReseedTemplateFormats } from './reseed-template-formats';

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

const setup = () => {
  const row = { id: 'template-1', name: 'Pastry Green Christmas Special Menu', doc: sourceDoc() };
  const prisma = {
    designTemplate: {
      findMany: vi.fn().mockResolvedValue([row]),
      update: vi.fn().mockResolvedValue(row),
    },
  };
  const designerDoc = { validate: vi.fn((doc) => doc) };
  const designService = {
    regenPreviews: vi.fn().mockResolvedValue({ templates: { failed: 0 } }),
  };
  const command = new ReseedTemplateFormats(prisma as never, designerDoc as never, designService as never);
  return { command, prisma, designerDoc, designService, row };
};

describe('ReseedTemplateFormats', () => {
  beforeEach(() => vi.clearAllMocks());

  it('validates an exact-name dry run without writing or rendering', async () => {
    const { command, prisma, designerDoc, designService } = setup();
    const result = await command.run('Pastry Green Christmas Special Menu', 'org-1', 'dry-run');

    expect(prisma.designTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        name: 'Pastry Green Christmas Special Menu', deletedAt: null,
        OR: [{ organizationId: 'org-1' }, { isSystem: true, organizationId: null }],
      },
    }));
    expect(designerDoc.validate).toHaveBeenCalledTimes(1);
    expect(prisma.designTemplate.update).not.toHaveBeenCalled();
    expect(designService.regenPreviews).not.toHaveBeenCalled();
    expect(result).toMatchObject({ matched: 1, updated: 0, failed: 0, dryRun: true });
    expect(result.templates[0]).toMatchObject({
      id: 'template-1', status: 'dry-run', outputs: ['Primary', 'Secondary'],
    });
  });

  it('rebuilds secondary content from the unchanged primary and regenerates its preview', async () => {
    const { command, prisma, designerDoc, designService } = setup();
    const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');
    const regenerated = designerDoc.validate.mock.calls[0][0];

    expect(regenerated.outputs[0]).toEqual(sourceDoc().outputs[0]);
    expect(regenerated.outputs[1]).toMatchObject({ id: 'secondary', name: 'Secondary' });
    expect(regenerated.outputs[1].children[0]).toMatchObject({ text: 'Original' });
    expect(regenerated.outputs[1].children[0].id).not.toBe('primary-text');
    expect(prisma.designTemplate.update).toHaveBeenCalledWith({
      where: { id: 'template-1' }, data: { doc: regenerated },
    });
    expect(designService.regenPreviews).toHaveBeenCalledWith('org-1', { templateIds: ['template-1'] });
    expect(result.templates[0].status).toBe('regenerated');
  });

  it('reports preview failure after a validated document update', async () => {
    const { command, designService } = setup();
    designService.regenPreviews.mockResolvedValue({ templates: { failed: 1 } });
    const result = await command.run('Pastry Green Christmas Special Menu', 'org-1');

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.templates[0].status).toBe('preview-failed');
  });

  it('rejects an unknown mode before querying', async () => {
    const { command, prisma } = setup();
    await expect(command.run('Pastry Green Christmas Special Menu', 'org-1', 'apply')).rejects.toThrow(
      "Mode must be 'dry-run' when provided"
    );
    expect(prisma.designTemplate.findMany).not.toHaveBeenCalled();
  });
});
