import { Command, Positional } from 'nestjs-command';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { reseedImageOutputsFromPrimary } from '@postmill-ai/nestjs-libraries/media/designer-doc/seed-copy';
import { analyzeImageFormatConsistency } from '@postmill-ai/nestjs-libraries/media/designer-doc/format-consistency';
import type { DesignerDoc, DesignerOutput } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { mkdir, rename, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { resolve } from 'path';

interface ReseedFormatChange {
  outputId: string;
  name: string;
  beforeElements: number;
  afterElements: number;
  changedElements: number;
}

interface ReseedTemplateResult {
  id: string;
  name: string;
  outputs: string[];
  formatChanges: ReseedFormatChange[];
  consistency?: {
    before: ReturnType<typeof consistencySummary>;
    after: ReturnType<typeof consistencySummary>;
  };
  backupPath?: string;
  status: 'dry-run' | 'regenerated' | 'preview-failed' | 'failed';
}

const consistencySummary = (doc: DesignerDoc) => {
  const consistency = analyzeImageFormatConsistency(doc);
  return {
    offCanvasText: consistency.offCanvasText.length,
    safeZoneOverlaps: consistency.safeZoneOverlaps.length,
    missingLinkedElements: consistency.missingLinkedElements.length,
    unassessed: consistency.unassessed.length,
  };
};

const outputElements = (output: DesignerOutput) => [
  ...output.children,
  ...(output.pages ?? []).flatMap((page) => page.children),
];

const comparableElement = (element: object) => {
  const { id, parentId, originId, productSceneProductId, ...content } =
    element as Record<string, unknown>;
  return content;
};

const formatChanges = (before: DesignerDoc, after: DesignerDoc): ReseedFormatChange[] =>
  after.outputs.map((output, index) => {
    if (!('children' in output)) throw new Error('Only static image templates can be reseeded');
    const previous = before.outputs[index];
    if (!previous || !('children' in previous)) throw new Error('Template output count changed during reseeding');
    const beforeElements = outputElements(previous);
    const afterElements = outputElements(output);
    let changedElements = 0;
    for (let elementIndex = 0; elementIndex < Math.max(beforeElements.length, afterElements.length); elementIndex++) {
      const oldElement = beforeElements[elementIndex];
      const newElement = afterElements[elementIndex];
      if (!oldElement || !newElement ||
          JSON.stringify(comparableElement(oldElement)) !== JSON.stringify(comparableElement(newElement))) {
        changedElements++;
      }
    }
    return {
      outputId: output.id,
      name: output.name,
      beforeElements: beforeElements.length,
      afterElements: afterElements.length,
      changedElements,
    };
  });

@Injectable()
export class ReseedTemplateFormats {
  private readonly _logger = new Logger(ReseedTemplateFormats.name);

  constructor(
    private readonly _prisma: PrismaService,
    private readonly _designerDoc: DesignerDocService,
    private readonly _designService: DesignService,
  ) {}

  private async backupDocument(template: { id: string; name: string; doc: unknown }) {
    const directory = process.env.TEMPLATE_RESEED_BACKUP_DIRECTORY ||
      resolve(tmpdir(), 'postmill-template-reseed');
    await mkdir(directory, { recursive: true });
    const backupPath = resolve(
      directory,
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${template.id}.json`
    );
    const temporary = `${backupPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(template, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, backupPath);
    return backupPath;
  }

  @Command({
    command: 'templates:reseed-formats <name> <org> [mode]',
    describe: 'Rebuild exact-name template variants from their primary output; mode=dry-run validates without writing',
  })
  async run(
    @Positional({ name: 'name', type: 'string' }) name: string,
    @Positional({ name: 'org', type: 'string' }) org: string,
    @Positional({ name: 'mode', type: 'string' }) mode?: string,
  ) {
    if (mode && mode !== 'dry-run') throw new Error("Mode must be 'dry-run' when provided");
    const dryRun = mode === 'dry-run';
    const templates = await this._prisma.designTemplate.findMany({
      where: {
        name,
        deletedAt: null,
        OR: [{ organizationId: org }, { isSystem: true, organizationId: null }],
      },
      select: { id: true, name: true, doc: true },
      orderBy: { id: 'asc' },
    });
    const results: ReseedTemplateResult[] = [];
    let updated = 0;
    let failed = 0;

    for (const template of templates) {
      let outputs: string[] = [];
      let changes: ReseedFormatChange[] = [];
      let consistency: ReseedTemplateResult['consistency'];
      let backupPath: string | undefined;
      try {
        const before = this._designerDoc.validate(template.doc as unknown as DesignerDoc);
        const doc = reseedImageOutputsFromPrimary(before);
        if (doc.mode !== 'image' || doc.outputs.some((output) => !('children' in output))) {
          throw new Error('Only static image templates can be reseeded');
        }
        const validated = this._designerDoc.validate(doc);
        outputs = validated.outputs.map((output) => output.name);
        changes = formatChanges(before, validated);
        consistency = { before: consistencySummary(before), after: consistencySummary(validated) };
        for (const change of changes) {
          this._logger.log(
            `Template ${template.id} format ${change.name}: changedElements=${change.changedElements} before=${change.beforeElements} after=${change.afterElements}`
          );
        }
        if (dryRun) {
          results.push({ id: template.id, name: template.name, outputs, formatChanges: changes, consistency, status: 'dry-run' });
          continue;
        }
        backupPath = await this.backupDocument(template);
        this._logger.log(`Template ${template.id} previous document backed up to ${backupPath}`);
        await this._prisma.designTemplate.update({
          where: { id: template.id },
          data: { doc: validated as object },
        });
        updated++;
        const previews = await this._designService.regenPreviews(org, {
          templateIds: [template.id],
          includeSystemTemplates: true,
        });
        if (previews.templates.failed > 0) {
          failed++;
          results.push({ id: template.id, name: template.name, outputs, formatChanges: changes, consistency, backupPath, status: 'preview-failed' });
          continue;
        }
        results.push({ id: template.id, name: template.name, outputs, formatChanges: changes, consistency, backupPath, status: 'regenerated' });
      } catch (error) {
        failed++;
        results.push({ id: template.id, name: template.name, outputs, formatChanges: changes, consistency, backupPath, status: 'failed' });
        this._logger.warn(`Template ${template.id} was not fully reseeded: ${(error as Error)?.message}`);
      }
    }

    this._logger.log(
      `Template format reseed ${dryRun ? 'dry-run' : 'apply'}: matched=${templates.length} updated=${updated} failed=${failed}`
    );
    if (failed > 0) {
      // Every row has already been processed; surface the partial/total failure to
      // upgrade scripts and operator automation through the CLI exit status.
      this._logger.error(
        `Template format reseed ${dryRun ? 'dry-run' : 'apply'} failed for ${failed} of ${templates.length} matching template(s)`
      );
      process.exitCode = 1;
    }
    return { matched: templates.length, updated, failed, dryRun, templates: results };
  }
}
