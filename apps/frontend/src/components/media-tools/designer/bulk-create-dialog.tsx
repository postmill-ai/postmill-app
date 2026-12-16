'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  applyBulkAssignments,
  collectBulkAssignmentTargets,
  collectBulkVariables,
  type BulkAssignmentTarget,
  type BulkVariable,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/bulk-variables';
import { parseSpreadsheetText } from '@postmill-ai/frontend/components/shared/csv';
import { Button } from '@postmill-ai/react/form/button';
import SafeImage from '@postmill-ai/react/helpers/safe.image';
import { buildBulkTemplateCsv, inferBulkHeaderKind } from './bulk-create-template';
import { readErrorMessage } from './read-error-message';

type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;
type Row = Record<string, string>;

export interface BulkCreateSource {
  kind: 'design' | 'template' | 'draft';
  id?: string;
  name: string;
  doc?: ReturnType<Store['getState']>['doc'];
}

interface BulkCreateDialogProps {
  store: Store;
  source?: BulkCreateSource;
  onClose: () => void;
}

interface JobResult {
  row: number;
  designId?: string;
  fileIds: string[];
  editableFileId?: string;
  error?: string;
}

interface BulkJob {
  id: string;
  status: string;
  batchId?: string;
  artifactUrl?: string;
  error?: string | null;
  progress?: { done: number; total: number };
  results?: JobResult[];
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;

const mapBulkRows = (
  sourceRows: Row[],
  doc: ReturnType<Store['getState']>['doc'],
  mapping: Record<string, string>,
) => {
  const variables = collectBulkVariables(doc);
  if (!variables.length) return sourceRows;
  return sourceRows.map((source) => Object.fromEntries(variables.map((variable) => [
    variable.name,
    source[mapping[variable.name]] ?? '',
  ])));
};

export const BulkCreateDialog: FC<BulkCreateDialogProps> = ({ store, source, onClose }) => {
  const t = useT();
  const fetch = useFetch();
  const fileInput = useRef<HTMLInputElement>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [sourceRows, setSourceRows] = useState<Row[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const mappingRef = useRef(mapping);
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewLoadingRef = useRef(false);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [job, setJob] = useState<BulkJob | null>(null);
  const doc = store((state) => state.doc);
  const designName = store((state) => state.designName);
  const resolvedSource = source || { kind: 'draft' as const, name: designName };
  const selectedIds = store((state) => state.selectedIds);
  const variables = useMemo(() => collectBulkVariables(doc), [doc]);
  const assignmentTargets = useMemo(() => collectBulkAssignmentTargets(doc), [doc]);

  const rows = useMemo(
    () => mapBulkRows(sourceRows, doc, mapping),
    [sourceRows, doc, mapping],
  );
  const updateMapping = (next: Record<string, string>) => {
    mappingRef.current = next;
    setMapping(next);
  };
  const currentSubmission = () => {
    const current = store.getState();
    return {
      doc: current.doc,
      designName: current.designName,
      rows: mapBulkRows(sourceRows, current.doc, mappingRef.current),
    };
  };
  const assignmentTargetLabel = (target: BulkAssignmentTarget) =>
    target.gradientStopIndex === undefined
      ? target.label
      : `${target.label} ${t('designer_bulk_gradient_stop', 'gradient stop {{number}}', { number: target.gradientStopIndex + 1 })}`;

  useEffect(() => () => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
  }, []);

  const poll = useCallback((jobId: string) => {
    const tick = async () => {
      try {
        const response = await fetch(`/media/designs/bulk-create/${jobId}`);
        if (!response.ok) throw new Error(t('designer_bulk_status_failed', 'Could not read the Bulk Create status.'));
        const next = await response.json() as BulkJob;
        setJob(next);
        if (next.status === 'completed' || next.status === 'failed') return;
        pollTimer.current = setTimeout(tick, 2000);
      } catch (cause) {
        setError((cause as Error).message);
      }
    };
    void tick();
  }, [fetch, t]);

  const handleFile = (file?: File) => {
    setError('');
    setPreviewUrl('');
    setJob(null);
    if (!file) return;
    setHeaders([]);
    setSourceRows([]);
    updateMapping({});
    setAssignments({});
    if (file.size > MAX_FILE_BYTES) {
      setError(t('designer_bulk_file_too_large', 'The spreadsheet is too large (maximum 5 MB).'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError(t('designer_bulk_read_failed', 'Could not read the spreadsheet.'));
    reader.onload = () => {
      try {
        const parsed = parseSpreadsheetText(String(reader.result || ''));
        if (parsed.length < 2) {
          setError(t('designer_bulk_no_rows', 'Add a header row and at least one data row.'));
          return;
        }
        const nextHeaders = parsed[0].map((header) => header.trim());
        if (nextHeaders.some((header) => !header)) {
          setError(t('designer_bulk_blank_header', 'Every column needs a header.'));
          return;
        }
        if (new Set(nextHeaders).size !== nextHeaders.length) {
          setError(t('designer_bulk_duplicate_header', 'Column headers must be unique.'));
          return;
        }
        if (parsed.length - 1 > 200) {
          setError(t('designer_bulk_too_many_rows', 'Bulk Create is limited to 200 data rows.'));
          return;
        }
        const nextRows = parsed.slice(1).map((cells) => Object.fromEntries(
          nextHeaders.map((header, index) => [header, cells[index] ?? ''])
        ));
        const selected = new Set(selectedIds);
        const orderedTargets = [...assignmentTargets].sort((a, b) =>
          Number(selected.has(b.elementId)) - Number(selected.has(a.elementId))
        );
        setHeaders(nextHeaders);
        setSourceRows(nextRows);
        updateMapping(Object.fromEntries(variables.map((variable) => [
          variable.name,
          nextHeaders.includes(variable.name)
            ? variable.name
            : nextHeaders.find((header) => inferBulkHeaderKind(header) === variable.kind) || nextHeaders[0],
        ])));
        setAssignments(Object.fromEntries(orderedTargets.map((target) => [
          target.id,
          selected.has(target.elementId)
            ? nextHeaders.find((header) => inferBulkHeaderKind(header) === target.kind) || ''
            : '',
        ])));
      } catch (cause) {
        setError((cause as Error).message || t('designer_bulk_parse_failed', 'Could not parse the spreadsheet.'));
      }
    };
    reader.readAsText(file);
  };

  const applyAssignments = () => {
    if (startingRef.current) return;
    setError('');
    setPreviewUrl('');
    try {
      const currentDoc = store.getState().doc;
      const nextDoc = applyBulkAssignments(currentDoc, assignments);
      const nextVariables = collectBulkVariables(nextDoc);
      const currentMapping = mappingRef.current;
      const nextMapping = Object.fromEntries(nextVariables.map((variable) => [
        variable.name,
        currentMapping[variable.name] || (headers.includes(variable.name) ? variable.name : headers[0]),
      ]));
      if (!store.getState().setDoc(nextDoc)) {
        throw new Error(t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.'));
      }
      updateMapping(nextMapping);
      store.getState().pushHistory('assign_bulk_create_variables');
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  const generatePreview = async () => {
    if (!sourceRows.length || previewLoadingRef.current || startingRef.current) return;
    previewLoadingRef.current = true;
    setPreviewLoading(true);
    setError('');
    try {
      const current = currentSubmission();
      const response = await fetch('/media/designs/bulk-generate', {
        method: 'POST',
        body: JSON.stringify({ doc: current.doc, rows: [current.rows[0]] }),
      });
      if (!response.ok) throw new Error(t('designer_bulk_preview_failed', 'Could not render the preview.'));
      const data = await response.json() as { images?: string[] };
      if (!data.images?.[0]) throw new Error(t('designer_bulk_preview_failed', 'Could not render the preview.'));
      setPreviewUrl(data.images[0]);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      previewLoadingRef.current = false;
      setPreviewLoading(false);
    }
  };

  const start = async () => {
    if (!sourceRows.length || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setError('');
    try {
      const current = currentSubmission();
      const response = await fetch('/media/designs/bulk-create', {
        method: 'POST',
        body: JSON.stringify({
          doc: current.doc,
          rows: current.rows,
          nameBase: current.designName || 'Bulk variation',
          sourceDesignId: resolvedSource.kind === 'design' ? resolvedSource.id : undefined,
          sourceTemplateId: resolvedSource.kind === 'template' ? resolvedSource.id : undefined,
          sourceName: resolvedSource.name,
        }),
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(
          response,
          t('designer_bulk_start_failed', 'Could not start Bulk Create.')
        ));
      }
      const created = await response.json() as { id: string; status: string; batchId?: string };
      setJob({ id: created.id, status: created.status, batchId: created.batchId });
      poll(created.id);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const downloadTemplate = () => {
    const csv = buildBulkTemplateCsv(headers, (header) =>
      variables.find((variable) => mapping[variable.name] === header)?.kind ||
      assignmentTargets.find((target) => assignments[target.id] === header)?.kind ||
      inferBulkHeaderKind(header)
    );
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${(designName || 'bulk-create').replace(/[\\/"]/g, '-')}-template.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const completed = job?.status === 'completed';
  const failed = job?.status === 'failed';
  const progress = job?.progress;
  const results = job?.results || [];

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[12px] text-newTextColor/65">
        {t('designer_bulk_description', 'Generate editable design variations from CSV or TSV data. Map columns to text, image, and color variables, preview one row, then create the batch.')}
      </p>
      <p className="text-[12px] text-textColor/70">
        {t('designer_bulk_source', 'Source: {{name}}', { name: resolvedSource.name })}
      </p>
      <details className="rounded-md border border-studioBorder p-3 text-[12px] text-newTextColor/65">
        <summary className="cursor-pointer font-medium text-textColor">
          {t('designer_bulk_spreadsheet_format', 'Spreadsheet format')}
        </summary>
        <div className="mt-2 space-y-2">
          <p>{t('designer_bulk_format_headers', 'Use the first row for unique column headers. Plain text works for text; use #RRGGBB for colors.')}</p>
          <p>{t('designer_bulk_format_images', 'Images accept direct HTTPS URLs, Google Drive sharing links, or =IMAGE("https://…") formulas. Single-quoted formulas and semicolon argument separators work too.')}</p>
          <p>{t('designer_bulk_format_atomic', 'Every row is validated first. If any row fails, the whole batch stops without partial designs or a ZIP.')}</p>
          <Button secondary onClick={downloadTemplate}>
            {t('designer_bulk_download_template', 'Download CSV template')}
          </Button>
        </div>
      </details>
      {!job && (
        <>
          <input
            ref={fileInput}
            type="file"
            accept=".csv,.tsv,text/csv,text/tab-separated-values"
            className="hidden"
            onChange={(event) => {
              handleFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <Button
            secondary
            onClick={() => fileInput.current?.click()}
            className="border-dashed border-designerAccent/50 text-btnPrimaryAccent"
          >
            {t('designer_bulk_choose_file', 'Choose CSV or TSV file')}
          </Button>
          {!!sourceRows.length && (
            <div className="text-[11px] text-textColor/60">
              {t('designer_bulk_rows_loaded', '{{count}} data rows loaded', { count: sourceRows.length })}
            </div>
          )}
          {!!variables.length && !!headers.length && (
            <div className="space-y-2">
              <div className="text-[12px] font-medium text-textColor/70">{t('designer_bulk_map_columns', 'Map spreadsheet columns')}</div>
              {variables.map((variable: BulkVariable) => (
                <label key={variable.name} className="grid grid-cols-[1fr_1.4fr] items-center gap-3 text-[12px]">
                  <span className="text-textColor/70">
                    {variable.name} · {t(`designer_bulk_kind_${variable.kind}`, variable.kind)}
                  </span>
                  <select
                    aria-label={t('designer_bulk_mapping_for', 'Column for {{name}}', { name: variable.name })}
                    value={mapping[variable.name] || ''}
                    onChange={(event) => updateMapping({
                      ...mappingRef.current,
                      [variable.name]: event.target.value,
                    })}
                    className="h-[30px] px-2 rounded-md bg-newBgColor border border-studioBorder text-textColor"
                  >
                    {headers.map((header) => <option key={header} value={header}>{header}</option>)}
                  </select>
                </label>
              ))}
            </div>
          )}
          {!!rows.length && !!assignmentTargets.length && (
            <div className="space-y-2 rounded-md border border-studioBorder p-3">
              <div className="text-[12px] font-medium text-textColor/70">
                {t('designer_bulk_assign_elements', 'Assign design elements')}
              </div>
              <p className="text-[11px] text-textColor/55">
                {t('designer_bulk_assign_description', 'Choose a spreadsheet column for each text, image, or color you want to vary. One column can feed multiple elements.')}
              </p>
              <div className="max-h-[260px] space-y-2 overflow-y-auto">
                {assignmentTargets.map((target) => (
                  <label key={target.id} className="grid grid-cols-[1fr_1.4fr] items-center gap-3 text-[12px]">
                    <span className="flex min-w-0 items-center gap-2 text-textColor/70">
                      {target.kind === 'image' && (
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded border border-studioBorder bg-designerCanvas text-[9px]">
                          {target.thumbnailUrl ? (
                            <SafeImage
                              src={target.thumbnailUrl}
                              alt={t('designer_bulk_image_target_thumbnail', '{{name}} thumbnail', { name: target.label })}
                              width={32}
                              height={32}
                              className="h-full w-full object-cover"
                            />
                          ) : t('designer_bulk_kind_image', 'image')}
                        </span>
                      )}
                      <span className="min-w-0 break-words">
                        {assignmentTargetLabel(target)} · {t(`designer_bulk_kind_${target.kind}`, target.kind)}
                      </span>
                    </span>
                    <select
                      aria-label={t('designer_bulk_assignment_for', 'Column for {{name}} ({{kind}})', {
                        name: assignmentTargetLabel(target),
                        kind: target.kind,
                      })}
                      value={assignments[target.id] || ''}
                      onChange={(event) => {
                        setAssignments((current) => ({ ...current, [target.id]: event.target.value }));
                        setPreviewUrl('');
                      }}
                      className="h-[30px] px-2 rounded-md bg-newBgColor border border-studioBorder text-textColor"
                    >
                      <option value="">{t('designer_bulk_not_assigned', 'Do not assign')}</option>
                      {headers.map((header) => <option key={header} value={header}>{header}</option>)}
                    </select>
                  </label>
                ))}
              </div>
              <Button
                secondary
                disabled={!Object.values(assignments).some((column) => !!column) || starting}
                onClick={applyAssignments}
              >
                {t('designer_bulk_apply_assignments', 'Apply variable assignments')}
              </Button>
            </div>
          )}
          {!!rows.length && !variables.length && !assignmentTargets.length && (
            <p className="text-[11px] text-dangerText">
              {t('designer_bulk_no_variables', 'Add an editable text, image, or color element before creating variations.')}
            </p>
          )}
          {!!rows.length && (
            <div className="flex gap-2">
              <Button secondary loading={previewLoading} disabled={!variables.length || starting} onClick={generatePreview}>
                {t('designer_bulk_preview', 'Preview first row')}
              </Button>
              <Button loading={starting} disabled={!variables.length} onClick={start}>
                {t('designer_bulk_start', 'Create {{count}} variations', { count: rows.length })}
              </Button>
            </div>
          )}
          {previewUrl && (
            <div className="rounded-md border border-studioBorder p-2 bg-designerCanvas flex justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element -- server-rendered row preview */}
              <img src={previewUrl} alt={t('designer_bulk_preview_alt', 'First Bulk Create row')} className="max-h-[300px] object-contain" />
            </div>
          )}
        </>
      )}

      {job && (
        <div className="space-y-3">
          <div className="text-[13px] font-medium text-textColor">
            {completed
              ? t('designer_bulk_complete', 'Bulk Create complete')
              : failed
                ? t('designer_bulk_failed', 'Bulk Create failed')
                : t('designer_bulk_running', 'Creating variations…')}
          </div>
          {progress && (
            <div className="text-[12px] text-textColor/60">
              {t('designer_bulk_progress', '{{done}} of {{total}} rows processed', progress)}
            </div>
          )}
          {job.error && <div role="alert" className="text-[12px] text-dangerText">{job.error}</div>}
          {completed && (
            <p className="text-[12px] text-newTextColor/65">
              {t('designer_bulk_editable_note', 'Every row remains editable in Recent Designs. The ZIP also includes each .pdesign file, the source template, and the normalized CSV.')}
            </p>
          )}
          {completed && job.artifactUrl && (
            <div className="flex flex-wrap items-center gap-3">
              <a href={job.artifactUrl} target="_blank" rel="noreferrer" className="inline-block px-3 py-2 rounded-md bg-designerAccent text-[12px] text-white hover:bg-designerAccent/80">
                {t('designer_bulk_download_zip', 'Download PNG + editable designs (.zip)')}
              </a>
              <a
                href={job.batchId ? `/media/designer?batchId=${encodeURIComponent(job.batchId)}` : '/media/designer'}
                className="text-[12px] text-btnPrimaryAccent hover:underline"
              >
                {job.batchId
                  ? t('designer_bulk_open_batch', 'Open batch')
                  : t('designer_bulk_open_recent', 'Open Recent Designs')}
              </a>
            </div>
          )}
          {!!results.length && (
            <div className="max-h-[260px] overflow-y-auto rounded-md border border-studioBorder divide-y divide-studioBorder">
              {results.map((result) => (
                <div key={result.row} className="flex items-center justify-between gap-3 p-2 text-[12px]">
                  <span className="text-textColor/70">{t('designer_bulk_row', 'Row {{row}}', { row: result.row })}</span>
                  {result.designId ? (
                    <a href={`/media/designer?designId=${result.designId}`} className="text-btnPrimaryAccent hover:underline">
                      {t('designer_bulk_open_design', 'Open editable design')}
                    </a>
                  ) : (
                    <span className="text-dangerText">{result.error || t('designer_bulk_row_failed', 'Failed')}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {error && <div role="alert" className="text-[12px] text-dangerText">{error}</div>}
      <div className="flex justify-end">
        <Button secondary onClick={onClose}>
          {t('close', 'Close')}
        </Button>
      </div>
    </div>
  );
};
