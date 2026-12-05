import { Command, Positional } from 'nestjs-command';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { DesignerDocService } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.service';
import { reseedImageOutputsFromPrimary } from '@postmill-ai/nestjs-libraries/media/designer-doc/seed-copy';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

interface ReseedTemplateResult {
  id: string;
  name: string;
  outputs: string[];
  status: 'dry-run' | 'regenerated' | 'preview-failed' | 'failed';
}

@Injectable()
export class ReseedTemplateFormats {
  private readonly _logger = new Logger(ReseedTemplateFormats.name);

  constructor(
    private readonly _prisma: PrismaService,
    private readonly _designerDoc: DesignerDocService,
    private readonly _designService: DesignService,
  ) {}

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
      try {
        const doc = reseedImageOutputsFromPrimary(template.doc as unknown as DesignerDoc);
        if (doc.mode !== 'image' || doc.outputs.some((output) => !('children' in output))) {
          throw new Error('Only static image templates can be reseeded');
        }
        const validated = this._designerDoc.validate(doc);
        outputs = validated.outputs.map((output) => output.name);
        if (dryRun) {
          results.push({ id: template.id, name: template.name, outputs, status: 'dry-run' });
          continue;
        }
        await this._prisma.designTemplate.update({
          where: { id: template.id },
          data: { doc: validated as object },
        });
        updated++;
        const previews = await this._designService.regenPreviews(org, { templateIds: [template.id] });
        if (previews.templates.failed > 0) {
          failed++;
          results.push({ id: template.id, name: template.name, outputs, status: 'preview-failed' });
          continue;
        }
        results.push({ id: template.id, name: template.name, outputs, status: 'regenerated' });
      } catch (error) {
        failed++;
        results.push({ id: template.id, name: template.name, outputs, status: 'failed' });
        this._logger.warn(`Template ${template.id} was not fully reseeded: ${(error as Error)?.message}`);
      }
    }

    this._logger.log(
      `Template format reseed ${dryRun ? 'dry-run' : 'apply'}: matched=${templates.length} updated=${updated} failed=${failed}`
    );
    return { matched: templates.length, updated, failed, dryRun, templates: results };
  }
}
