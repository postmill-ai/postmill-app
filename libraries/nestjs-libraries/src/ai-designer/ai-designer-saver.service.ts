import { Injectable, Logger } from '@nestjs/common';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { DesignService } from '@postmill-ai/nestjs-libraries/database/prisma/design/design.service';
import { DesignRenderService } from '@postmill-ai/nestjs-libraries/media/design-render/design-render.service';
import type { DesignerDoc } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { docWithVideoPosters } from '@postmill-ai/nestjs-libraries/media/designer-doc/video-poster';
import type { AiDesignerRenderResult } from './ai-designer.types';
import { aiDesignerFailureLog } from './conductor/failure-recovery';

interface SaveOptions {
  name?: string;
  saveFolderId?: string | null;
  campaignId?: string;
  /**
   * The design this save REPLACES when a chat revision creates a new `Design`
   * row (KAN-2104). Registration retires the superseded design's delivered
   * page rows too, so Files holds one current set per revised variant instead
   * of one set per revision.
   */
  supersedesDesignId?: string;
  /**
   * Register a quota-counted `File` row per rendered page. TRUE only for the
   * final delivery state: the conductor's QC loops re-render every page on
   * every pass, and registering each pass multiplied the org's File rows (and
   * storage quota) by the number of saves. Intermediate saves pass `false` —
   * the page buffers still land in storage (the critic needs reachable URLs,
   * and the previous set is deleted once superseded) but no `File` rows are
   * created; `registerPreviews` mints them once, at delivery.
   */
  registerPreviews?: boolean;
}

/**
 * The single `Design` writer for the AI Designer pipeline: agents compose and
 * return docs, only this service persists them (and their rendered previews).
 */
@Injectable()
export class AiDesignerSaverService {
  private readonly _logger = new Logger(AiDesignerSaverService.name);
  /**
   * The un-registered page buffers a design's last save wrote — path plus the
   * exact byte count — keyed by design. Every intermediate save writes a
   * fresh set; the superseded set is deleted here so a 10-pass QC loop holds
   * one set per design, not ten. The critic reads a set between saves, never
   * across one, so deletion is safe. The sizes are what `registerPreviews`
   * stamps on the delivery `File` rows, so delivery neither re-renders nor
   * re-reads the pages. Cleared by `registerPreviews`, when the final set
   * becomes the delivery files.
   */
  private readonly _transientPreviews = new Map<
    string,
    { path: string; size: number }[]
  >();

  constructor(
    private readonly _renderService: DesignRenderService,
    private readonly _storageService: StorageService,
    private readonly _fileService: FileService,
    private readonly _designService: DesignService
  ) {}

  async saveDesign(
    orgId: string,
    userId: string,
    variantId: string,
    doc: DesignerDoc,
    options: SaveOptions = {}
  ): Promise<AiDesignerRenderResult> {
    const firstOutput = doc.outputs[0];
    const base = {
      name: options.name || `AI design ${variantId}`,
      doc,
      width: firstOutput?.width ?? 1080,
      height: firstOutput?.height ?? 1080,
      campaignId: options.campaignId,
    };

    // Render (and quota-gate the whole page set) before creating the Design
    // row or writing the first buffer: a set that cannot fit must fail with
    // the storage 402 and leave no row and no orphaned objects.
    const rendered = await this._renderWithinQuota(
      orgId,
      doc,
      options.saveFolderId ?? null
    );

    if (options.registerPreviews === false) {
      // The row needs nothing from the render, so create it AFTER the render
      // and aggregate quota gate, then key transient-buffer tracking by id.
      const design = await this._designService.createDesign(orgId, userId, base);
      try {
        const persisted = await this._persistRenderedFiles(
          orgId,
          doc,
          options,
          rendered,
          design.id
        );
        return { designId: design.id, variantId, ...persisted };
      } catch (err) {
        // No preview was delivered on a failed deferred save: `_persist`
        // already removed the page objects it wrote, so remove the just-created
        // Design row too instead of leaving an empty orphan.
        try {
          await this._designService.deleteDesign?.(orgId, design.id);
        } catch (cleanupErr) {
          this._logger.warn(
            `Failed to roll back deferred design ${design.id}: ${aiDesignerFailureLog(cleanupErr)}`
          );
        }
        throw err;
      }
    }

    const persisted = await this._persistRenderedFiles(
      orgId,
      doc,
      options,
      rendered
    );
    const design = await this._designService.createDesign(orgId, userId, {
      ...base,
      previewFileId: persisted.outputPreviews[0]?.fileId,
    });

    return {
      designId: design.id,
      variantId,
      ...persisted,
    };
  }

  /**
   * Re-render an existing design in place (no new `Design` row).
   */
  async updateDesign(
    orgId: string,
    designId: string,
    variantId: string,
    doc: DesignerDoc,
    options: SaveOptions = {}
  ): Promise<AiDesignerRenderResult> {
    const rendered = await this._renderWithinQuota(
      orgId,
      doc,
      options.saveFolderId ?? null
    );
    const persisted = await this._persistRenderedFiles(
      orgId,
      doc,
      options,
      rendered,
      designId
    );

    await this._designService.updateDesign(orgId, designId, {
      doc,
      // No previewFileId when previews are unregistered: there is no File row
      // to point at, and the existing pointer must survive the QC loop.
      ...(options.registerPreviews === false
        ? {}
        : { previewFileId: persisted.outputPreviews[0]?.fileId }),
    });

    return {
      designId,
      variantId,
      ...persisted,
    };
  }

  /**
   * Mint the delivery File rows for a design whose saves ran with
   * `registerPreviews: false`: one row per page, created from the buffers the
   * final save already wrote (NO re-render), plus the Design row's preview
   * pointer. This is the only moment QC-loop renders become quota-counted
   * library files. Returns the previews with their real `fileId`s.
   */
  async registerPreviews(
    orgId: string,
    designId: string,
    result: AiDesignerRenderResult,
    options: SaveOptions = {}
  ): Promise<AiDesignerRenderResult['outputPreviews']> {
    const baseName = options.name || 'ai-design';
    // Measure every delivered page BEFORE minting any row, and gate the whole
    // set once. `saveGeneratedMedia` still quota-checks each row inside the
    // per-org lock as the final authority, but without this aggregate gate a
    // multi-page set that only fits page-by-page would mint page 1 and fail
    // 402 on page 2, leaving a partial registration (KAN-1678 review).
    const previewSizes = await Promise.all(
      result.outputPreviews.map((preview) =>
        this._deliveredPreviewSize(orgId, designId, preview.url)
      )
    );
    // The buffers were written by _renderAndPersistFiles through the adapter the
    // save folder resolves to; record that same backend as the row's provenance
    // and pass it as the quota destination (an entitled BYO folder waives the
    // hosted cap; platform/root writes stay metered).
    const storageProviderId =
      await this._storageService.resolveStorageConfigIdForFolder(
        options.saveFolderId ?? null,
        orgId
      );
    if (result.outputPreviews.length > 0) {
      await this._storageService.assertWithinQuota(
        orgId,
        previewSizes.reduce((total, size) => total + size, 0),
        storageProviderId
      );
    }
    // The set this registration supersedes: every live page row the previous
    // registration minted for this design — and, when a chat revision created
    // a NEW Design row, for the design it replaced (KAN-2104). Only the
    // design's page-1 preview pointer was retired before; pages 2..N of the
    // earlier revision stayed live in Files and in hosted usage.
    const supersededIds = [
      ...new Set(
        [designId, options.supersedesDesignId].filter(
          (id): id is string => !!id
        )
      ),
    ];
    const superseded = (
      await Promise.all(
        supersededIds.map((id) =>
          this._fileService.findAiDesignerDeliveryPreviews(orgId, id)
        )
      )
    ).flat();
    // The replaced design survives a chat revision — it stays in My Designs
    // and remains the chat session's target. The row its `previewFileId`
    // points at is its gallery card, so that ONE row must stay live
    // (KAN-2104 review). Its other pages are still retired; the design being
    // re-registered loses its whole old set. Without this, retention later
    // hard-deletes the row and the FK sets `previewFileId` to null, blanking
    // the card.
    const replacedDesign =
      options.supersedesDesignId && options.supersedesDesignId !== designId
        ? await this._designService.getDesign(orgId, options.supersedesDesignId)
        : null;
    const retainedPreviewFileId = replacedDesign?.previewFileId ?? null;
    const outputPreviews: AiDesignerRenderResult['outputPreviews'] = [];
    const registeredIds: string[] = [];
    let pageIndex = 0;
    try {
      for (const preview of result.outputPreviews) {
        const file = await this._fileService.saveGeneratedMedia(orgId, {
          name: `${baseName}-${preview.formatId || pageIndex}.png`,
          path: preview.url,
          type: 'image/png',
          folderId: options.saveFolderId ?? null,
          storageProviderId,
          storageConfigId: storageProviderId,
          // The delivered rows are what the org's Files usage (and hosted
          // quota) count — a size-less row stores 0 and is invisible to the
          // meter (KAN-1678). `saveGeneratedMedia` quota-checks this count too.
          fileSize: previewSizes[pageIndex],
          // Stamp every page so the NEXT registration can retire this whole
          // set (KAN-2104). Deliberately not `aiDesigner`/`internal`: these
          // rows are deliverables and must stay visible in Files.
          metadata: {
            aiDesignerDelivery: 'preview',
            designId,
            pageIndex,
          },
        });
        outputPreviews.push({
          ...preview,
          fileId: file.id,
          fileSize: previewSizes[pageIndex],
        });
        registeredIds.push(file.id);
        pageIndex++;
      }
      await this._designService.updateDesign(orgId, designId, {
        previewFileId: outputPreviews[0]?.fileId,
      });
    } catch (err) {
      // All-or-nothing: retire any rows this attempt minted, but leave the
      // superseded set (and its pointer) untouched so a failed revision keeps
      // a complete, current delivery. The page buffers themselves stay — the
      // conductor still delivers those preview URLs.
      await this._rollbackDeliveryRows(orgId, registeredIds);
      throw err;
    }
    // The tracked buffers are the delivered files now — never deleted by a
    // transient cleanup.
    this._transientPreviews.delete(designId);
    // Only after the new rows and the design pointer landed: retire the whole
    // superseded set so a multi-page design holds one current delivery and
    // counts once toward Files usage. The replaced design's page-1 row is
    // kept — it is that design's live gallery card (KAN-2104 review).
    await this._retireDeliveryPreviews(
      orgId,
      superseded.filter((preview) => preview.id !== retainedPreviewFileId)
    );
    return outputPreviews;
  }

  /** Best-effort removal of the rows a failed registration minted. */
  private async _rollbackDeliveryRows(orgId: string, ids: string[]) {
    for (const id of ids) {
      try {
        await this._fileService.softDelete(id, orgId);
      } catch (err) {
        this._logger.warn(
          `Failed to roll back an uncommitted delivery preview ${id}: ${aiDesignerFailureLog(err)}`
        );
      }
    }
  }

  /**
   * Retire a superseded delivery set: soft-delete each live row so Files shows
   * one current set and `getStorageBytes` (the hosted quota) counts the design
   * once. The stored objects deliberately stay: every delivered page URL and
   * fileId is embedded in the persisted delivery message, and the superseded
   * design's card still points at page 1 — deleting the object would break
   * that history. The objects are reused, not orphaned. Best-effort per row:
   * one failed cleanup must not fail a successful registration.
   */
  private async _retireDeliveryPreviews(
    orgId: string,
    previews: { id: string }[]
  ) {
    for (const preview of previews) {
      try {
        await this._fileService.softDelete(preview.id, orgId);
      } catch (err) {
        this._logger.warn(
          `Failed to retire a superseded delivery preview row ${preview.id}: ${aiDesignerFailureLog(err)}`
        );
      }
    }
  }

  /**
   * Byte size of a buffer this design's last save wrote. Normally a map
   * lookup (the save recorded the exact `page.length` it handed the adapter);
   * a set this instance did not write falls back to reading the stored object
   * so a delivery row can never silently land as 0 bytes.
   */
  private async _deliveredPreviewSize(
    orgId: string,
    designId: string,
    path: string
  ): Promise<number> {
    const tracked = this._transientPreviews
      .get(designId)
      ?.find((buffer) => buffer.path === path);
    if (tracked) return tracked.size;
    const adapter = await this._storageService.getLocalAdapterForOrg(orgId);
    return (await adapter.readFile(path)).length;
  }

  /**
   * Render every output once and gate the WHOLE page set against the org's
   * remaining hosted storage before any row exists or any object is written.
   * Per-page checks in `_persistRenderedFiles` remain a backstop, but a set
   * whose combined bytes exceed the cap must fail as a unit with the storage
   * 402 instead of writing pages and partially registering them (KAN-1678
   * review).
   */
  private async _renderWithinQuota(
    orgId: string,
    doc: DesignerDoc,
    saveFolderId?: string | null
  ): Promise<{
    pages: Buffer[];
    contactSheetUrl: string;
    contrastViolations?: AiDesignerRenderResult['contrastViolations'];
  }> {
    // Render every output once; the contact sheet composites the same buffers
    // (rendering twice would double CPU and re-fetch every image element).
    // VIDEO outputs render through their t=0 POSTER projection (synthetic
    // image output, `designer-doc/video-poster`) — previews, the contact
    // sheet and the critic's re-check keep working on video docs without the
    // render container. The projection preserves output count and order, so
    // `doc.outputs[pageIndex]` below still names the right preview.
    const renderDoc = docWithVideoPosters(doc);
    const pages = await this._renderService.renderAllPages(renderDoc, { orgId });
    const contactSheet = await this._renderService.renderContactSheet(renderDoc, {
      orgId,
      pages,
    });

    // Deterministic audits on the same page buffers — contrast, painted-ink
    // collisions, imagery visibility — merged into one violations array. Each
    // audit is individually fail-soft: a sampling failure must never block a
    // save, and one audit's exception must not discard another's findings.
    const violations: NonNullable<
      AiDesignerRenderResult['contrastViolations']
    > = [];

    // Text-over-imagery contrast. The backdrop render (the doc with text
    // hidden) is skipped entirely when no text can sit over imagery — the
    // audit is guaranteed empty then, and a second full render per save is
    // real money inside the QC loops.
    if (this._renderService.docHasTextOverImagery(doc)) {
      try {
        // The audit judges each text box against a BACKDROP render (the doc
        // with text hidden) so a box's own glyphs don't dominate its measured
        // variance. Rendered here and threaded through so the pipeline renders
        // exactly twice — composite + backdrop — however often it audits.
        // Fail-soft: a backdrop failure falls back to the composite.
        let backdrops = pages;
        try {
          backdrops = await this._renderService.renderAllPages(doc, {
            orgId,
            hideText: true,
          });
        } catch {
          backdrops = pages;
        }
        violations.push(
          ...(await this._renderService.auditTextContrast(
            doc,
            pages,
            backdrops
          ))
        );
      } catch (err) {
        this._logger.warn(
          `Text-contrast audit failed: ${aiDesignerFailureLog(err)}`
        );
      }
    }

    // Painted-ink collisions: pure measurement, no pixels — always cheap.
    try {
      violations.push(...(await this._renderService.auditTextCollisions(doc)));
    } catch (err) {
      this._logger.warn(
        `Text-collision audit failed: ${aiDesignerFailureLog(err)}`
      );
    }

    // Imagery visibility: samples the already-rendered composites, and only
    // when the doc actually declares imagery (the audit scans first and
    // returns without touching sharp otherwise).
    try {
      violations.push(
        ...(await this._renderService.auditImageryVisibility(doc, pages))
      );
    } catch (err) {
      this._logger.warn(
        `Imagery-visibility audit failed: ${aiDesignerFailureLog(err)}`
      );
    }

    const contrastViolations = violations.length > 0 ? violations : undefined;

    if (pages.length > 0) {
      // Resolve the destination before the aggregate gate: an entitled BYO
      // folder holds its bytes in the org's own bucket, so the hosted cap does
      // not apply; platform/root writes keep a null config and stay metered.
      const storageConfigId =
        await this._storageService.resolveStorageConfigIdForFolder(
          saveFolderId ?? null,
          orgId,
          { forWrite: true }
        );
      await this._storageService.assertWithinQuota(
        orgId,
        pages.reduce((total, page) => total + page.length, 0),
        storageConfigId
      );
    }

    // The contact sheet exists ONLY to feed the vision critic — it is a QC
    // artifact (framed, labeled per output), never a deliverable. It rides
    // memory as a data URI: the critic inlines local paths into exactly this
    // shape anyway, and persisting it to storage on every save leaked one
    // file per save with no File row and no cleanup.
    const contactSheetUrl = `data:image/png;base64,${contactSheet.toString('base64')}`;

    return {
      pages,
      contactSheetUrl,
      ...(contrastViolations ? { contrastViolations } : {}),
    };
  }

  private async _persistRenderedFiles(
    orgId: string,
    doc: DesignerDoc,
    options: SaveOptions,
    rendered: {
      pages: Buffer[];
      contactSheetUrl: string;
      contrastViolations?: AiDesignerRenderResult['contrastViolations'];
    },
    designId?: string
  ): Promise<Omit<AiDesignerRenderResult, 'designId' | 'variantId'>> {
    // Write delivery files to the backend the save folder belongs to — the
    // folder picker may target a BYO mount, and recording the file under that
    // folder while writing to platform storage would break later reads/deletes.
    const { adapter, configId } =
      await this._storageService.resolveAdapterForFolderWithConfigId(
        options.saveFolderId ?? null,
        orgId,
        { forWrite: true }
      );
    const register = options.registerPreviews !== false;

    // The caller-supplied name is the FULL base — do not append the variantId
    // here. Callers already embed it (or a `-revised` suffix / timestamp) in
    // the name, so appending again compounded on every critic pass:
    // `announcement-<id>-revised-<id>-revised-ig-post.png`.
    const baseName = options.name || 'ai-design';

    const outputPreviews: AiDesignerRenderResult['outputPreviews'] = [];
    const written: { path: string; size: number }[] = [];
    const mintedIds: string[] = [];
    let pageIndex = 0;
    try {
      for (const page of rendered.pages) {
        const output = doc.outputs[pageIndex];
        // Per-page backstop after the aggregate gate above: a concurrent
        // upload between the aggregate check and this write still cannot
        // push the org over quota. Pass the resolved destination config so a
        // BYO folder waives the hosted meter on both sides of the write.
        await this._storageService.assertWithinQuota(
          orgId,
          page.length,
          configId
        );
        const path = await adapter.writeBuffer(page, 'image/png');
        written.push({ path, size: page.length });
        if (register) {
          const file = await this._fileService.saveGeneratedMedia(orgId, {
            name: `${baseName}-${output?.formatId || pageIndex}.png`,
            path,
            type: 'image/png',
            folderId: options.saveFolderId ?? null,
            storageProviderId: configId,
            storageConfigId: configId,
            fileSize: page.length,
          });
          mintedIds.push(file.id);
          outputPreviews.push({
            formatId: output?.formatId || `output-${pageIndex}`,
            fileId: file.id,
            url: file.path,
          });
        } else {
          // Unregistered intermediate render: reachable URL for the critic and
          // the progressive preview, but no File row and no quota — the fileId
          // is minted by registerPreviews at delivery.
          outputPreviews.push({
            formatId: output?.formatId || `output-${pageIndex}`,
            fileId: '',
            url: path,
          });
        }
        pageIndex++;
      }
    } catch (err) {
      // A failed persist must not leave a partial set behind: roll back any
      // rows minted in this call and remove the objects it wrote.
      await this._rollbackDeliveryRows(orgId, mintedIds);
      for (const item of written) {
        try {
          await adapter.removeFile(item.path);
        } catch (cleanupErr) {
          this._logger.warn(
            `Failed to remove a rolled-back preview buffer ${item.path}: ${aiDesignerFailureLog(cleanupErr)}`
          );
        }
      }
      throw err;
    }

    if (!register && designId) {
      // Superseded intermediate buffers are trash the moment the new set is
      // written. Best-effort: a delete failure must not fail the save.
      const previous = this._transientPreviews.get(designId) ?? [];
      this._transientPreviews.set(designId, written);
      for (const stale of previous) {
        try {
          await adapter.removeFile(stale.path);
        } catch (err) {
          this._logger.warn(
            `Failed to remove a superseded preview buffer ${stale.path}: ${aiDesignerFailureLog(err)}`
          );
        }
      }
    }

    return {
      outputPreviews,
      contactSheetUrl: rendered.contactSheetUrl,
      ...(rendered.contrastViolations
        ? { contrastViolations: rendered.contrastViolations }
        : {}),
    };
  }
}
