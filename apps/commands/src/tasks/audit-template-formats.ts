import { Command, Positional } from 'nestjs-command';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { analyzeImageFormatConsistency } from '@postmill-ai/nestjs-libraries/media/designer-doc/format-consistency';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { mkdir, rename, writeFile } from 'fs/promises';
import { dirname, resolve } from 'path';

@Injectable()
export class AuditTemplateFormats {
  private readonly _logger = new Logger(AuditTemplateFormats.name);

  constructor(
    private readonly _prisma: PrismaService,
    private readonly _designerDoc: DesignerDocService,
  ) {}

  @Command({
    command: 'templates:audit-formats <report> [org]',
    describe: 'Audit store template variants for off-canvas text, safe-zone overlaps, and missing linked elements without writing documents',
  })
  async run(
    @Positional({ name: 'report', type: 'string' }) report: string,
    @Positional({ name: 'org', type: 'string' }) org?: string,
  ) {
    const templates = await this._prisma.designTemplate.findMany({
      where: {
        deletedAt: null,
        ...(org ? {
          OR: [{ organizationId: org }, { isSystem: true, organizationId: null }],
        } : { isSystem: true, organizationId: null }),
      },
      select: { id: true, name: true, doc: true },
      orderBy: { id: 'asc' },
    });

    const results = templates.map((template) => {
      try {
        const doc = this._designerDoc.validate(template.doc as unknown as DesignerDoc);
        if (doc.mode !== 'image' || doc.outputs.some((output) => !('children' in output))) {
          return {
            id: template.id,
            name: template.name,
            status: 'unsupported' as const,
            reason: 'Only static image templates can be audited',
          };
        }
        const consistency = analyzeImageFormatConsistency(doc);
        const outputs = doc.outputs.map((output, outputIndex) => ({
          outputIndex,
          outputId: output.id,
          formatId: output.formatId,
          name: output.name,
          width: output.width,
          height: output.height,
        }));
        return {
          id: template.id,
          name: template.name,
          status: consistency.offCanvasText.length || consistency.safeZoneOverlaps.length ||
            consistency.missingLinkedElements.length
            ? 'flagged' as const
            : 'clear' as const,
          outputs,
          ...consistency,
        };
      } catch {
        return {
          id: template.id,
          name: template.name,
          status: 'invalid' as const,
          reason: 'Document validation failed',
        };
      }
    });

    const reportBody = {
      version: 1,
      scope: { organizationId: org ?? null, includeSystem: true },
      summary: {
        matched: results.length,
        clear: results.filter((result) => result.status === 'clear').length,
        flagged: results.filter((result) => result.status === 'flagged').length,
        unsupported: results.filter((result) => result.status === 'unsupported').length,
        invalid: results.filter((result) => result.status === 'invalid').length,
      },
      templates: results,
    };
    const reportPath = resolve(report);
    await mkdir(dirname(reportPath), { recursive: true });
    const temporary = `${reportPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(reportBody, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, reportPath);
    this._logger.log(
      `Template format audit: matched=${reportBody.summary.matched} flagged=${reportBody.summary.flagged} ` +
      `unsupported=${reportBody.summary.unsupported} invalid=${reportBody.summary.invalid} report=${reportPath}`
    );
    return { ...reportBody, reportPath };
  }
}
