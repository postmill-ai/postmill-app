import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { join, resolve } from 'path';
import { AuditTemplateFormats } from './audit-template-formats';

const text = (id: string, patch: Record<string, unknown> = {}) => ({
  id, originId: id, type: 'text', text: 'Headline', x: 20, y: 20, width: 200, height: 60,
  fontSize: 40, rotation: 0, opacity: 1, locked: false, hidden: false, ...patch,
});
const image = (id: string) => ({
  id, originId: id, type: 'image', src: '/uploads/qr.png', x: 20, y: 100, width: 100, height: 100,
  rotation: 0, opacity: 1, locked: false, hidden: false,
});
const output = (id: string, children: object[]) => ({
  id, formatId: id, name: id, width: 1000, height: 500, background: '#fff',
  contentLinkGroup: 'linked', children,
});
const sourceDoc = () => ({
  version: 17,
  mode: 'image' as const,
  outputs: [
    output('primary', [text('headline'), image('qr')]),
    output('secondary', [text('headline-copy', { originId: 'headline', x: 950, width: 100 })]),
  ],
});

const withReportDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(resolve('.audit-template-formats-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const setup = (rows: object[] = [{ id: 'template-1', name: 'Travel Holiday Design', doc: sourceDoc() }]) => {
  const prisma = {
    designTemplate: {
      findMany: vi.fn().mockResolvedValue(rows),
      update: vi.fn(),
    },
  };
  const designerDoc = { validate: vi.fn((doc) => doc) };
  return {
    command: new AuditTemplateFormats(prisma as never, designerDoc as never),
    prisma,
    designerDoc,
  };
};

describe('AuditTemplateFormats', () => {
  beforeEach(() => vi.clearAllMocks());

  it('audits system templates and writes a sanitized deterministic report without document writes', async () => {
    await withReportDirectory(async (directory) => {
      const { command, prisma } = setup();
      const reportPath = join(directory, 'report.json');
      const result = await command.run(reportPath);

      expect(prisma.designTemplate.findMany).toHaveBeenCalledWith({
        where: { deletedAt: null, isSystem: true, organizationId: null },
        select: { id: true, name: true, doc: true },
        orderBy: { id: 'asc' },
      });
      expect(prisma.designTemplate.update).not.toHaveBeenCalled();
      expect(result.summary).toEqual({ matched: 1, clear: 0, flagged: 1, unsupported: 0, invalid: 0 });
      expect(result.templates[0]).toMatchObject({
        id: 'template-1', status: 'flagged',
        offCanvasText: [expect.objectContaining({ outputIndex: 1, elementId: 'headline-copy' })],
        missingLinkedElements: [expect.objectContaining({ outputIndex: 1, originId: 'qr' })],
      });
      const persisted = JSON.parse(await readFile(reportPath, 'utf8'));
      expect(persisted).toEqual({ ...result, reportPath: undefined });
      expect(JSON.stringify(persisted)).not.toContain('/uploads/qr.png');
      expect(JSON.stringify(persisted)).not.toContain('Headline');
    });
  });

  it('flags a stored LinkedIn Banner safe-zone collision without exposing content', async () => {
    await withReportDirectory(async (directory) => {
      const banner = {
        ...output('linkedin-banner', [text('headline', { y: 200 })]),
        width: 1584,
        height: 396,
      };
      const { command } = setup([{
        id: 'template-banner',
        name: 'Travel Holiday Design',
        doc: { version: 17, mode: 'image', outputs: [banner] },
      }]);

      const result = await command.run(join(directory, 'report.json'));

      expect(result.summary.flagged).toBe(1);
      expect(result.templates[0]).toMatchObject({
        status: 'flagged',
        safeZoneOverlaps: [expect.objectContaining({
          elementId: 'headline', zone: 'Profile Photo', outputIndex: 0,
        })],
      });
      expect(JSON.stringify(result)).not.toContain('Headline');
    });
  });

  it('optionally includes an organization and reports unsupported video documents', async () => {
    await withReportDirectory(async (directory) => {
      const video = { ...sourceDoc(), mode: 'video' };
      const { command, prisma } = setup([{ id: 'video', name: 'Video', doc: video }]);
      const result = await command.run(join(directory, 'report.json'), 'org-1');
      expect(prisma.designTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          deletedAt: null,
          OR: [{ organizationId: 'org-1' }, { isSystem: true, organizationId: null }],
        },
      }));
      expect(result.summary.unsupported).toBe(1);
      expect(result.templates[0]).toMatchObject({ status: 'unsupported' });
    });
  });

  it('reports invalid documents without exposing validation details', async () => {
    await withReportDirectory(async (directory) => {
      const { command, designerDoc } = setup();
      designerDoc.validate.mockImplementation(() => { throw new Error('sensitive validation detail'); });
      const result = await command.run(join(directory, 'report.json'));
      expect(result.templates[0]).toEqual({
        id: 'template-1', name: 'Travel Holiday Design', status: 'invalid', reason: 'Document validation failed',
      });
    });
  });
});
