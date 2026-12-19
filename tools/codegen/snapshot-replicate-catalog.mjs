#!/usr/bin/env node
// Snapshot Replicate allowlist model input schemas into the provider metadata.
//
// Usage:
//   REPLICATE_API_TOKEN=<token> node tools/codegen/snapshot-replicate-catalog.mjs
//   node tools/codegen/snapshot-replicate-catalog.mjs --offline
//   node tools/codegen/snapshot-replicate-catalog.mjs --offline --check
//
// Without a token the script still emits model ids (so completeness tests pass)
// but leaves fields empty; the output is marked NEEDS-LIVE-SMOKE-TEST.
// Offline mode instead preserves committed fields and notes, applies curated
// field policies, and never calls Replicate.
//
// A token-backed refresh aborts (exit 1, no write) if any model fetch fails:
// a partial online refresh must never replace committed input schemas with
// empty ones while reporting success.
//
// The committed snapshot is the runtime source of truth — the app never calls
// Replicate at catalog time.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const METADATA_FILE = path.join(
  __dirname,
  '../../libraries/providers/replicate/src/v1/metadata.ts',
);
const ALLOWLIST_FILE = path.join(
  __dirname,
  '../../libraries/nestjs-libraries/src/media/replicate-studio/replicate-catalog.allowlist.ts',
);
const CONVERTER_FILE = path.join(
  __dirname,
  '../../libraries/nestjs-libraries/src/media/replicate-studio/replicate-schema-to-model-fields.ts',
);

const BASE = 'https://api.replicate.com/v1';
const TOKEN = process.env.REPLICATE_API_TOKEN || process.env.REPLICATE_API_KEY;
const OFFLINE = process.argv.includes('--offline');
const CHECK = process.argv.includes('--check');
const require = createRequire(import.meta.url);

const ALLOWLIST_TO_MEDIA_CATEGORY = {
  'text-to-image': 'text-to-image',
  'image-to-image': 'image-to-image',
  'background-remove': 'image-bg-remove',
  'upscale': 'image-upscale',
  'inpaint': 'image-inpaint',
  'text-to-video': 'text-to-video',
  'image-to-video': 'image-to-video',
  'video-to-video': 'video-to-video',
  'video-upscale': 'video-upscale',
  'video-background': 'video-background',
  'text-to-music': 'text-to-music',
};

function evaluateTsFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const result = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.Preserve,
      removeComments: true,
      importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
    },
    reportDiagnostics: false,
  });
  const exports = {};
  const moduleObj = { exports };
  const fn = new Function(
    'exports',
    'module',
    'require',
    '__dirname',
    '__filename',
    result.outputText,
  );
  fn(exports, moduleObj, require, path.dirname(file), file);
  return moduleObj.exports;
}

const allowlistModule = evaluateTsFile(ALLOWLIST_FILE);
const converterModule = evaluateTsFile(CONVERTER_FILE);
const MODEL_ALLOWLIST = allowlistModule.MODEL_ALLOWLIST;
const CATEGORIES = allowlistModule.CATEGORIES;
const convertReplicateInputSchema = converterModule.convertReplicateInputSchema;

function readExistingMetadata() {
  const source = fs.readFileSync(METADATA_FILE, 'utf8');
  const match = source.match(
    /export\s+const\s+metadata\s*:\s*ProviderMetadata\s*=\s*(\{[\s\S]*\});/,
  );
  if (!match) throw new Error('Could not read the committed Replicate metadata snapshot');
  return JSON.parse(match[1]);
}

const existingMetadata = readExistingMetadata();
const existingModelsByCategoryAndId = new Map(
  Object.entries(existingMetadata?.mediaModels ?? {})
    .flatMap(([category, models]) =>
      models.map((model) => [`${category}:${model.id}`, model]),
    ),
);

function applyCuratedFieldPolicies(modelId, fields) {
  if (modelId === 'minimax/video-01') {
    return fields.filter((field) => field.name !== 'duration');
  }
  const policies = {
    'google/veo-3.1': { choices: [4, 6, 8], defaultValue: 8 },
    'bytedance/seedance-1-pro': { choices: [5, 10], defaultValue: 5 },
    'kwaivgi/kling-v2.5-turbo-pro': { choices: [5, 10], defaultValue: 5 },
  };
  const policy = policies[modelId];
  if (!policy || fields.length === 0) return fields;
  return fields.map((field) => {
    if (field.name !== 'duration') return field;
    const next = {
      ...field,
      type: 'select',
      options: policy.choices.map((value) => ({ value: String(value), label: String(value) })),
      default: String(policy.defaultValue),
    };
    delete next.min;
    delete next.max;
    delete next.step;
    return next;
  });
}

function categoryFromAllowlistKey(key) {
  return ALLOWLIST_TO_MEDIA_CATEGORY[key] || null;
}

async function fetchModel(owner, name) {
  const res = await fetch(`${BASE}/models/${owner}/${name}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    throw new Error(`Replicate fetch failed for ${owner}/${name}: ${res.status}`);
  }
  return res.json();
}

// Models that must stay in metadata.ts but are intentionally absent from the
// Replicate Studio picker. Without this list a re-run silently drops them from
// metadata.ts and the defaults resolver stops offering Replicate for them
// (#221 dropped `image-outpaint` this way, breaking Expand Image). Magic Grab
// pins `bria/eraser` directly in the adapter instead of listing it in the
// inpaint picker, so it belongs here rather than in MODEL_ALLOWLIST.
const METADATA_ONLY_MODELS = {
  'image-outpaint': ['black-forest-labs/flux-fill-pro'],
  'image-inpaint': ['bria/eraser'],
};

// A refresh that could not validate every model must not be silently accepted:
// writing it would replace previously committed input schemas with empty ones
// (or drop a new model entry to an empty schema) while exiting 0. Online mode
// therefore aborts without writing when any model fetch fails.
export function shouldAbortOnlineRefresh({ offline, token, failureCount }) {
  return Boolean(token) && !offline && failureCount > 0;
}

// Pure-ish core (file reads/writes and network are injected) so the merge
// contract is unit-testable. Token-backed and offline runs start `fields` from
// the committed snapshot, so a failed refresh preserves the prior schema instead
// of blanking it. Tokenless runs keep their documented empty-fields behaviour.
export async function buildReplicateMetadata({
  offline = false,
  token = '',
  fetchModel: fetchModelForRefresh = fetchModel,
  allowlist = MODEL_ALLOWLIST,
  metadataOnlyModels = METADATA_ONLY_MODELS,
  existingModelsByCategoryAndId:
    existingByCategoryAndId = existingModelsByCategoryAndId,
} = {}) {
  const mediaModels = {};
  let fetched = 0;
  const failures = [];

  const sources = [
    ...Object.entries(allowlist).map(([key, ids]) => [
      categoryFromAllowlistKey(key),
      ids,
    ]),
    ...Object.entries(metadataOnlyModels),
  ];

  for (const [category, modelIds] of sources) {
    if (!category) continue;

    for (const modelId of modelIds) {
      const [owner, name] = modelId.split('/');
      const existing = existingByCategoryAndId.get(`${category}:${modelId}`);
      // Tokenless runs keep their documented behavior (empty fields + banner).
      let fields = token || offline ? (existing?.fields ?? []) : [];
      let modelName = existing?.label ?? name;

      if (token && !offline) {
        try {
          const data = await fetchModelForRefresh(owner, name);
          const schemas =
            data.latest_version?.openapi_schema?.components?.schemas;
          const inputSchema = schemas?.Input || null;
          // A response without any usable Input properties would erase every
          // committed field; treat it as a failed refresh so the prior schema is
          // preserved.
          const hasInputProperties =
            Boolean(inputSchema?.properties) &&
            Object.keys(inputSchema.properties).length > 0;
          if ((existing?.fields?.length ?? 0) > 0 && !hasInputProperties) {
            throw new Error('response contained no usable Input schema');
          }
          modelName = data.name || name;
          fields = convertReplicateInputSchema(inputSchema, schemas);
          fetched++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          failures.push({ category, modelId, message });
        }
      }

      if (!mediaModels[category]) mediaModels[category] = [];
      mediaModels[category].push({
        ...existing,
        id: modelId,
        label: modelName,
        fields: applyCuratedFieldPolicies(modelId, fields),
      });
    }
  }

  // Orchestration categories have no per-model catalog (they resolve via the
  // image-frame / vision / TTS pools), so they don't appear in `mediaModels`.
  // Replicate's text-to-image models make it a valid Slide-Generator frame source,
  // so keep `image-slide` rather than letting the keys-only derivation drop it.
  const ORCHESTRATION_CATEGORIES = ['image-slide'];

  const metadata = {
    id: 'replicate',
    displayName: 'replicate',
    kind: 'direct',
    domains: ['media'],
    mediaCategories: Array.from(
      new Set([...Object.keys(mediaModels), ...ORCHESTRATION_CATEGORIES]),
    ).sort(),
    hasModelList: false,
    mediaModels,
    website: 'https://replicate.com',
    description: {
      en: 'Run and fine-tune open-source image, video, and audio models through one API — from FLUX and Stable Diffusion to video upscalers and music generators.',
    },
  };

  return { mediaModels, metadata, fetched, failures };
}

async function main() {
  const { mediaModels, metadata, fetched, failures } =
    await buildReplicateMetadata({
      offline: OFFLINE,
      token: TOKEN,
    });

  for (const failure of failures) {
    console.warn(`Could not fetch ${failure.modelId}: ${failure.message}`);
  }

  if (
    shouldAbortOnlineRefresh({
      offline: OFFLINE,
      token: TOKEN,
      failureCount: failures.length,
    })
  ) {
    const attempted = fetched + failures.length;
    console.error(
      `Replicate snapshot refresh aborted: ${failures.length} of ${attempted} model fetches failed. ` +
        'No metadata was written; re-run when Replicate is reachable.',
    );
    process.exitCode = 1;
    return;
  }

  const originalSource = fs.readFileSync(METADATA_FILE, 'utf8');
  let newObject = `export const metadata: ProviderMetadata = ${JSON.stringify(
    metadata,
    null,
    2,
  )};`;
  if (!TOKEN && !OFFLINE) {
    newObject =
      '// NEEDS-LIVE-SMOKE-TEST: fields below were emitted without a REPLICATE_API_TOKEN.\n// Re-run this script with a token to populate per-model fields.\n' +
      newObject;
  }
  // Match (and drop) any prior NEEDS-LIVE-SMOKE-TEST banner so a token-backed re-run
  // after a tokenless run doesn't leave a stale, now-inaccurate comment behind.
  const source = originalSource.replace(
    /(?:\/\/\s*NEEDS-LIVE-SMOKE-TEST:[^\n]*\n(?:\/\/[^\n]*\n)*)?export\s+const\s+metadata\s*:\s*ProviderMetadata\s*=\s*\{[\s\S]*?\n\};/,
    newObject,
  );
  if (CHECK) {
    if (source !== originalSource) {
      console.error('Replicate metadata is out of date. Run snapshot-replicate-catalog.mjs.');
      process.exitCode = 1;
    } else {
      console.log('Replicate metadata snapshot is up to date.');
    }
    return;
  }
  fs.writeFileSync(METADATA_FILE, source, 'utf8');

  console.log(
    `Wrote replicate metadata: ${Object.keys(mediaModels).length} categories, ${Object.values(
      mediaModels,
    ).reduce((s, a) => s + a.length, 0)} models.`,
  );
  if (OFFLINE) {
    console.log('Offline mode: preserved committed schemas; no Replicate calls made.');
  } else if (TOKEN) {
    console.log(`Fetched schemas: ${fetched} ok, ${failures.length} failed.`);
  } else {
    console.log('No REPLICATE_API_TOKEN provided — model fields are empty.');
  }
}

// Importing the module (tests) must not execute a refresh. Compare real paths:
// `import.meta.url` resolves symlinks while `process.argv[1]` keeps them, so a
// URL comparison would silently skip `main()` for symlinked invocations.
if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
