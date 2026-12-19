# Video rendering (developer view)

Local video compute for the Designer timeline and clip-merge: a request enqueues a render
job, an Inngest function (concurrency-capped) runs it either in-process (Chromium +
FFmpeg) or in a resource-capped Podman container, and the artifact lands in org storage
with one `video_export` credit charged. Sibling docs: `agents/backend.md`,
`agents/frontend.md`, `agents/jobs.md`, `agents/billing.md`.

## Render ops

| Op | Job marker | What it does | Entry |
|---|---|---|---|
| `design` | `provider = 'chromium-ffmpeg'` | Encodes a Designer timeline composition (headless Chromium frame capture → FFmpeg) to mp4/webm/gif/animated-webp + thumbnail | `POST /design/render-video` → `VideoRenderService.enqueueRender` |
| `merge` | `model = 'local/ffmpeg-merge'`, `creditType = 'video_export'` | FFmpeg trim + xfade merge of stored clips | `POST /media/replicate/merge` (MEDIA + VIDEO_EXPORTS billing gate) → `ReplicateRunnerService.runMerge` resolves clips host-side into the workdir and creates a `video_export` job, then `VideoRenderService.enqueueMerge` |
| template preview | `provider = 'chromium-ffmpeg'`, `creditType = 'none'`, payload carries `templateId` + `previewRevision` | Cheap animated-WebP thumbnail for a video-mode template (first 3 s, 12 fps, 0.5× scale) | Automatic fire-and-forget from `DesignTemplateController` create/update → `VideoRenderService.enqueueTemplatePreview` |

## Template animated previews

Saving a template whose `doc.mode === 'video'` (POST/PUT `/media/design-templates`)
fire-and-forget enqueues a preview render alongside the static JPEG thumbnail the
client already uploads. The flow reuses the `design` pipeline end-to-end:

- **Cap server-side, not in the worker.** `enqueueTemplatePreview` runs
  `capCompositionDuration` (`media/designer-doc/composition-cap.ts`) to slice the
  composition to the first `TEMPLATE_PREVIEW_DURATION_MS` (3 s) — clips starting
  at/after the cap are dropped, a straddling clip's `endMs` (and freeze tail) is
  truncated; in-clip timelines (keyframes, speed curves, words) are untouched
  because points past the new end never evaluate. `render-job-spec.ts` and the
  container worker are UNCHANGED (no `maxDurationMs` to thread through); the
  reduced `fps` (12) and `scale` (0.5) ride the existing payload/spec fields.
- **No credit.** The job is created with `creditType: 'none'` (`NO_CREDIT` in
  video-render.service.ts) and `MediaJobsActivity.processRenderJob` skips
  `recordCredit` for it. The sentinel exists because every other local render
  (design exports and merges, both `video_export`) IS charged — never switch to
  a null-means-free rule. Template Store replacement renders also use `NO_CREDIT`
  when their previous job completed, because that job already consumed the export
  credit; their reservation skips a second allowance check. The VIDEO_EXPORTS
  in-flight gate (`countInFlightVideoExports`) counts only `creditType = 'video_export'`
  rows, so previews and these replacements hold no entitlement slot.
- **Completion links the thumbnail — but only for the current revision.** The
  payload carries `templateId` and the template's `previewRevision` captured at
  enqueue time; every saved document bumps `DesignTemplate.previewRevision`.
  `processVideoRender` stores the animated WebP via `completeJobWithBuffer` with
  `metadata.internal = 'design-preview'` (hidden from the media-library listing),
  no separate JPEG thumbnail artifact, and `notify: false`; then
  `linkTemplatePreview` resolves the stored File row by `artifactUrl` and asks
  `DesignService.linkTemplatePreview` for a **conditional** thumbnail write
  (revision still current). A late render of an older save is discarded — its
  artifact is soft-deleted and neither the current preview nor its File is
  touched — so an older animation can never overwrite a newer edit. Linking is
  best-effort — a failure leaves the static JPEG in place and never fails the
  job.
- Template panel tiles render the thumbnail in a plain `<img>`, so the WebP
  animates on its own; no frontend changes.

## Job flow

1. **HTTP entry** — `apps/backend/src/api/routes/design.controller.ts` and
   `apps/backend/src/api/routes/replicate-studio.controller.ts`:
   `POST /design/render-video` and `POST /media/replicate/merge` are both gated by
   `@CheckPolicies(Create MEDIA, Create VIDEO_EXPORTS)` (billing; the `VIDEO_EXPORTS`
   check counts used credits **plus in-flight renders**) and
   `@RequirePermission('media', 'create')`. A merge creates its job with
   `creditType: 'video_export'`, so pending/processing merges reserve an in-flight slot
   exactly like a Designer export. Status polling: `GET /design/render-video/:jobId`
   (org-scoped `getJob` — a foreign job id returns null, not data). While a job is
   `processing`, the endpoint reads the real frame-capture progress
   (`video-render:progress:<jobId>`) and returns a true percent; the static 50 midpoint
   remains only as the fallback before the first report lands.
2. **Enqueue** — `libraries/nestjs-libraries/src/media/design-render/video-render.service.ts`
   (`VideoRenderService`):
   - **A clip's `fileId` alone is not a renderable source.** The document schema keeps
     `src` and `fileId` independently optional; `fileId` is the File-row reference
     (retention, poster extraction) while every renderer draws from `src`. A raw-JSON
     import could therefore carry a visible clip with a valid `fileId` and no `src`,
     which preflight accepted but the frame renderer silently skipped. Both
     `enqueueRender` and `enqueueTemplatePreview` now resolve fileId-only visual clips
     and image backgrounds through the org-owned File row (`File.path`) before the
     payload is stored (`composition-file-sources.ts`), and refuse the export with a
     400 when a reference cannot be resolved — an omitted clip is reported, never
     silently shipped. Resolution accepts only the document's own loadable `src`
     forms (`data:`, `http(s)`, same-origin `/uploads/`): a storage adapter with no
     public URL persists a bare key or `/<key>` that the headless page cannot fetch,
     so those stay unresolved instead of failing later inside the render. The File
     row must also be visual media (`image*`/`video*`); a document, audio or
     untyped row stays unresolved, because the frame renderer cannot decode it.
     An image background additionally requires an `image*` row: the frame renderer
     paints it with `loadImage`, so a `video*` row (valid for a clip) is reported
     as unresolved instead of being injected as `src` and decode-failing silently.
     `DesignService.importDesign` applies the same resolution to a
     raw `.json` doc before persisting it, so an imported clip is renderable in the
     editor and previews too (an unresolvable reference stays verbatim rather than
     failing the import). A resolved clip also inherits its `mediaType`
     hint from the File row's type (`video*`/`image*`) when it has none, so a
     generated video at an extensionless URL is drawn as video instead of an image.
     Hidden/audio tracks and sticker clips with frames are left untouched.
   - Validates the composition: **180 s duration cap** (`MAX_DURATION_MS`, lockstep with
     `MAX_VIDEO_DURATION_MS` in `media/designer-doc/designer-doc.limits.ts` and the
     frontend store clamp — enforced by `designer-doc.drift.spec.ts`),
     `validateVideoComposition` bounds
     (dims ≤ `MAX_DIMENSION`, fps ≤ 240, `MAX_TRACKS`, `MAX_CLIPS_PER_TRACK` from
     `media/designer-doc/designer-doc.limits.ts`) — a resource-DoS guard on input that
     drives Puppeteer/FFmpeg. Clip speeds and speed-curve point speeds are also checked
     before rendering: a clip speed is either `0` (the Freeze Frame hold sentinel) or
     `MIN_SPEED`..`MAX_SPEED` (`0.1`–`10`), and speed-curve points use the same
     `0.1`–`10` range. The FFmpeg mixer's `atempoChain` re-guards the tempo and bounds
     the filter chain, so a malformed composition can never grow the audio filtergraph
     without limit. The bounds apply to the EFFECTIVE render: the optional
     `scale` (0.25–4 resolution multiplier) and `fps` (24|30|60 override) DTO fields
     are folded into the composition copy before validation, and ride the payload +
     `DesignRenderJobSpec.options.scale` through to the encoder. The stored document is
     never mutated; on the render-route path the overrides reach the frame page as
     clamped `scale`/`fps` query params (`renderScale` on the served composition copy).
   - Track-level `muted` (audio tracks) is honored by both the preview engine and the
     FFmpeg mixer — a muted track's clips contribute nothing, not even to the ducking
     sidechain. Track-level `locked`/`hidden` (both optional-additive on doc v7):
     `locked` refuses clip drag/trim/split/delete, keyframe-lane retimes and
     curve edits, paint strokes into clip masks, smart-filter bakes, and every
     Clip Inspector write (gesture guards in the timeline, the shared
     `canWriteClip`/`resolveClipWriteTarget` store guard, and store guards in
     `updateClipSilent`/`removeClips`/`rippleDeleteClip(s)`/`splitClip`; the
     Inspector stays readable but its write wrappers and history commits no-op;
     refused writes never leave an empty undo entry; linked content propagation
     skips locked tracks on other formats); `hidden`
     excludes the track from EVERY renderer — `composeClipsAtPlayhead` in both the
     preview and the injected frame script, and the FFmpeg mixer treats a hidden
     track exactly like a muted one (it also feeds no ducking sidechain).
     `VideoOutput.markers` (optional-additive v7) are editor-only ruler state —
     no renderer reads them.
   - Visual `output.tracks` order is back-to-front in ALL visual paths: the preview composer, the
     time-zero poster projection and the injected frame renderer. Within a track, clips still compose
     by `startMs`; clips at different times may share that track. Clip arrangement changes only track
     order or collision-free same-type clip membership through `designer-doc/clip-arrangement.ts` —
     never clip timing or a renderer-private z-index. Keep all three paths reading the same document
     order after an arrange, Undo or save/reload; exported frames must match the preview stack.
     Arrangement expands persistent groups and active transition pairs together until stable,
     including groups introduced by transition partners. It refuses any completed plan whose
     before/after transition-pair sets differ, so track edits never create or remove a rendered
     transition window.
   - Clip transitions (`transitionIn`/`transitionOut`): `cut`, `fade`
     (fade-through-black — each clip owns half the window), `dissolve` (plain
     cross-fade), `slide`, `wipe` (incoming slides over a STATIC outgoing clip),
     `zoom` (scale about the centre), `blur` (gaussian ramp inversely to opacity,
     max 24 px). ALL of the per-frame maths lives in ONE shared module,
     `media/designer-doc/transitions.ts` (`transitionAdjustment` /
     `applyTransitionAdjustment`); the preview imports it and the frame page is
     handed it as source (`transitionsSource()`, injected like
     `keyframesSource`) — a frame-renderer spec pins the injected copy to the
     module. Blur rides the canvas/CSS filter pipeline in both renderers (merged
     into `ctx.filter` with the clip's own filters); in the Konva preview it
     applies to image/video/sticker clips (the FilteredClipImage offscreen
     path) — text/shape/caption clips show the opacity ramp only. Splitting a
     clip partitions its transitions (`splitClipTransitions` in
     `timeline-split.ts`): each half keeps only the edge still external to it,
     and the new internal boundary pairs nothing — a plain cut. A preserved
     duration clamps to the shortened half.
   - `RenderVideoDesignDto.scale` is any multiplier in 0.25–4 (the 720p/1080p/4K
     shorthands and platform presets resolve to one) and `normalizeLoudness`
     (default off) appends `loudnorm=I=-14:TP=-1.5` to the FINAL `amix` leg of
     the audio filtergraph (single-pass), riding the payload +
     `DesignRenderJobSpec.options` like scale/fps/bitrate. MP4/WebM encoding
     normalizes odd scaled frames to even dimensions (`trunc(iw/2)*2` ×
     `trunc(ih/2)*2`) because their 4:2:0 codecs reject odd rasters; animated
     GIF/WebP dimensions are unchanged. FFmpeg failures retain the first known
     encoder/filter diagnostic and log only safe render parameters, not design
     content or asset URLs.
   - Posters have two independent choices. `posterTimeMs` (integer, 0 through
     the composition duration) rides the Redis payload + job spec into encoder
     options: MP4/WebM/GIF seek there, animated WebP uses the nearest captured
     frame, and an absent value retains the legacy midpoint. The chosen value
     is saved as the rendered File's `thumbnailTimestamp` and included in
     create-post drafts. `posterUrl` must exactly match an org-owned image
     File path, validated before the pending job is created and again before
     completion; it is never fetched as an arbitrary URL. The lifecycle saves
     the effective poster, generated-poster metadata and timestamp BEFORE the
     job becomes `completed` or notifies, so polling cannot cache a partial
     state. `File.thumbnail` is the effective poster (custom when supplied,
     generated otherwise), while `File.metadata.generatedPosterUrl` preserves
     the rendered JPEG for rendered/custom switching. Polling returns both URLs plus `fileId`,
     `thumbnailTimestamp`, and `alt`; post-render changes go through the
     existing Files information endpoint.
   - Clip `volume` is keyframable: keyframes REPLACE the base volume where they span
     (both sides evaluate the shared `volumeAtClipTime`), and the mixer bakes the
     eased curve into `volume='<expr>':eval=frame` sampled at 100 ms steps
     (`design-render/volume-envelope.ts`) — fades stay separate downstream afade
     filters in both engines.
   - Text clips can carry a progressive reveal (`clip.textReveal`, optional-additive):
     the drawn string is sliced to a growing prefix (chars or words) as the playhead
     crosses the clip — NOT a keyframe channel (keyframes animate numeric props
     only). The maths live in ONE shared module, `media/designer-doc/text-reveal.ts`
     (`applyTextReveal` / `textRevealProgress`); the preview overlay imports it and
     the frame page is handed it as source (`textRevealSource()`, injected like
     `keyframesSource`). The Typewriter preset (`text-animation-presets.ts`) writes
     it at ~80 ms/char and replaces only the current entrance, leaving emphasis/exit keyframes intact.
     Presets are grouped into entrance, emphasis and exit, with one independently replaceable preset
     per category. Generated keyframes carry optional `animationPreset` metadata; untagged-only clips
     keep legacy interpolation, while tagged groups interpolate per property and compose x/y/rotation
     offsets additively, scale factors multiplicatively, and shared opacity multiplicatively on the
     clip's own opacity (a preset factor of 1 is the base, never 100%). Untagged
     manual frames retain legacy whole-frame interpolation and override composed values for their animated
     properties. All edit paths match timestamp plus preset identity; canvas gestures convert category-local
     values back through the current-base/preset-base relationship before writing, never storing the
     composited absolute transform. `animationPreset.base` preserves the transform at
     preset application, so later base edits translate/scale the complete result exactly once. Base resize
     uses the rendered after/before ratio so preset factors do not multiply the gesture. The preview
     and injected frame renderer share that evaluator. Exits are timed relative to the clip
     end; zoom presets scale width/height from the clip base and motion presets offset x/y/rotation.
     All visual track types share the same keyframe evaluator, while reveal stays text-only.
     Collaboration clip Y maps write, synchronize and read every optional clip field: scalars as
     values and structured fields (`fillGradient`, `textStroke`, `motionPath`, `textReveal` including
     `offsetMs`, `captionStyle`, beats, motion blur, QR, smart filters, text extrusion, voiceover,
     crop and focal point) as JSON. Older shared clips without a key rebuild without it.
   - Copy/Paste Animation writes only the existing keyframe, KAN-16 `motionPath`, and text-reveal
     channels through `designer-doc/animation-clipboard.ts`; there is no separate renderer or preset
     model. Pasted keyframe/reveal/path times are normalized from source to target duration. Position
     and rotation retain source deltas from each target's base, dimensions and font size use finite
     base ratios, and paths re-anchor between base centers through `translateMotionPath` and
     `rescaleMotionPathTimes`. Target content/assets, base geometry, timing, crop/focal state, speed,
     audio, and linked variants remain local and unchanged. Source volume is skipped; target volume
     keyframes survive, with their easing taking precedence at coincident timestamps. Audio clips keep
     the separate merge-based Copy/Paste Keyframes workflow for volume envelopes. Preview, poster, and
     injected export frames therefore evaluate the pasted document through the same `interpolateClipWithMotionPath` and reveal
     implementations as authored animation; acceptance must compare normalized timestamps and at least
     two `renderScale` values rather than only checking saved fields.
   - Text extrusion (`clip.textExtrusion`, optional-additive doc v12) draws bounded far-to-near
     silhouette copies behind the original text. `designer-doc/text-extrusion.ts` owns the offsets
     (depth ≤200) and is injected with `textExtrusionSource()`; the preview uses the same helper and
     the poster projects it to the static `extrusion` layer style. Reflow scales depth with font size.
   - Text fills and outlines (`clip.fillGradient`, `clip.textStroke`, optional-additive stroke in doc
     v14) share the image-text contract. Writing a stroke to an older video document stamps v14. Konva
     uses `gradientFillProps` and `fillAfterStrokeEnabled`; the frame renderer builds gradients with
     `buildStyleGradient` and paints through the injected `drawVideoText` (stroke before fill, miter
     limit 2). Only outlined text/captions fading below opacity 1 use a shared scratch bitmap at alpha 1,
     sized by the export scale with overhang padding and composited once; all other text stays vector.
     Caption words keep active/spoken solid colors and scale the outline with word-pop. Static
     posters project both fields to ordinary text elements. Strict and lenient schemas, clip ops, linked
     styles (nonzero outlines keep a 1px minimum), reflow and `.pdesign` retain them.
   - Speed (`clip.speed`) is pitch-preserving on both sides: the preview sets
     `playbackRate` with `preservesPitch`/`webkitPreservesPitch`, and the mixer's
     `atempo` is likewise pitch-preserving, so preview and export audio match.
     Exactly `0` is a **Freeze Frame hold**, not a playback rate: both mappings
     hold the source frame at `trimInMs` for the clip's timeline duration. The
     strict and lenient schemas accept `0` or the moving range `0.1–10`; a
     sub-minimum value is still rejected/clamped (only an exact 0 is a hold,
     so e.g. `0.05` never silently becomes a freeze). `migrateDoc` repairs
     stored holds that an older lenient save clamped to `0.1`, identifying
     them by the Freeze Frame split shape (a 2 s, curve-less clip flush between
     the two halves, at the source time Freeze Frame computed for the cut
     (`trimInMs` + elapsed for a constant-speed clip)). The
     ops patch schema keeps the `0.1–10` range — holds come from the Freeze
     Frame action, not a speed edit. A hold is silent in both renderers: the
     preview never creates its media element, and `mixAudio` skips it, leaving
     the hold's timeline duration as silence in the export.
   - Speed ramping (`clip.speedCurve`, optional-additive on doc v7): ≥2
     piecewise-linear `{atMs, speed}` points (atMs relative to the clip's
     TIMELINE start, speeds 0.1–10) REPLACE the constant `speed` in the
     playhead→source mapping — the source time is the integral of the curve
     (trapezoid areas), evaluated by ONE shared module,
     `media/designer-doc/speed-curve.ts` (`sourceTimeForClipTime` /
     `clipTimeForSourceTime` / `sourceTimeForPlayhead`). The preview imports
     it; the frame page is handed it as source (`speedCurveSource()`, injected
     like `keyframesSource`) — a spec pins the injected copy to the module and
     forbids a hand-written `sourceTimeForPlayhead` in the frame script (the
     old mirror had drifted: it never froze a `speed:0` clip). Reverse consumes
     the window from the tail (mirror of the curve time), `speed:0` freeze
     clips ignore the curve. In the editor the clip's timeline length is
     DERIVED from the curve — editing points keeps the consumed source window
     fixed and recomputes `endMs` through the inverse mapping, clamped inside
     the composition (never extends the output). Splitting uses
     `splitSourceForClip` for both constant-speed and ramped clips, so the cut
     source frame stays continuous in forward and reverse. A ramped clip also
     splits the curve at the cut (`splitSpeedCurveForClip`): each side keeps
     the points for the source window it plays, re-based (reversed clips
     mirror — the second half keeps the original trim-in). Splitting likewise
     divides the clip's own animation state: the first half keeps `fadeInMs`
     and `transitionIn`, the second
     `fadeOutMs` and `transitionOut` (never both of either pair on both halves,
     which dips at every cut and forms a fresh transition window there).
     `splitKeyframes` (`designer-doc/keyframes`) divides the keyframes per
     group — the manual frames and each preset category, the same grouping the
     renderer composes — and windows them to each half, re-basing the second.
     A boundary frame at the cut carries the group's original interpolated
     value, evaluated against the preset's `base` snapshot so a moved clip
     still meets the original at the cut. A segment that straddles the cut is
     subdivided with exact bezier handles (the quadratic presets, including
     `easeInOut` with a midpoint frame; de Casteljau for object handles), so
     both halves keep the authored curve instead of re-stretching a shorter
     segment. A group that sits wholly on one side only gains a boundary frame
     when it has frames before the cut (and an exit that starts after it is
     dropped from the first half), so finished presets stay recognisable to
     the inspector. An entrance that finishes by the cut stays on the first
     half (so it cannot replay); a straddled entrance continues from its
     boundary frame. A finished entrance or an exit that has not started is
     dropped only when that changes nothing: presets write absolute opacity, so
     if the held opacity still replaces the clip's own, that half keeps one
     held boundary frame instead. A looping emphasis preset keeps the
     unchanged cycle on the first half and a phase-rotated cycle on the second,
     so it resumes at `cutOffsetMs % cycleMs` instead of restarting. Both
     halves keep the clip's stored `keyframes` array shape — an empty array
     stays an empty array — so a split does not change the document.
     Timed text follows `designer-doc/timed-text-split`, the same rule Freeze
     Frame uses: a text reveal carries its elapsed `offsetMs` into the second
     half (clamped to the reveal window), and an implicit whole-clip reveal
     window is pinned to the ORIGINAL duration on both halves. Caption words
     stay IDENTICAL on both halves — a caption draws every word and only
     restyles the active one, so re-timing them would reflow the line at the
     cut and put `text` out of step with `words`. The elapsed time rides the
     clip-local `wordsOffsetMs`, which both renderers add when sampling the
     clip and which never propagates to a linked variant.
   - **Freeze Frame holds timed text too.** Ctrl+F splits a clip into first /
     frozen hold / resumed segments. The hold carries no fades or transitions,
     and it keeps the timed-text part from the cut (`splitTimedText`), including
     `wordsOffsetMs`. Because its `speed` is 0 both renderers sample the hold at
     `0 + wordsOffsetMs`, so the text reveal stays at the cut's progress and
     caption words keep the states they showed at the cut for the whole hold —
     the hold never shows the clip's first word. The resumed segment receives
     the Split contract at `resumeOffsetMs` (reveal `offsetMs` and
     `wordsOffsetMs`), so playback continues where the original would have been
     after the hold rather than replaying.
   - Ramped AUDIO is approximated: `mixAudio` keeps the constant-rate
     atrim/atempo chain but feeds it the curve's integrated source window and
     the clip's AVERAGE speed (`averageSpeedForClip`), logging a warn per
     ramped clip; the preview plays ramped audio elements at the same average.
     Variable-tempo audio is a separate project; the inspector notes the
     approximation next to the curve editor.
   - The selected video or audio clip's **Playback** group sits directly below Clip timing:
     Reverse uses the existing `clip.reverse` mapping. The video-only Original audio control writes
     volume zero and removes volume keyframes so no audible keyframe can bypass mute; unmute restores
     the selected clip's previous nonzero base volume, not another clip's. These are inspector UX
     only — no schema, preview mapping, or FFmpeg changes.
   - Timeline filmstrips use `preload="metadata"` and wait for `loadedmetadata` (WebKit may defer
     `loadeddata` until a seek), start after the first UI frame, and capture ONE source at a time
     through a shared queue. They never open a second full-source `preload="auto"` download per clip.
     The playback registry remains authoritative for real media elements and audio/volume behavior.
   - Clip `blendMode` (native canvas modes only — the schema's
     `CLIP_BLEND_MODES`) is honored by both renderers: the preview sets it as
     `globalCompositeOperation` on the clip's Konva node and the frame script
     sets it on the 2D context inside `drawClip`, both through the shared
     `canvasCompositeFor` mapping (the injected copy is drift-pinned to it). The
     blend applies to the clip's own layer draw; transition opacity/offset
     compositing is unaffected, and a motion-blurred clip blends its
     accumulation buffer once rather than per sample. Pixel-ops-only modes are
     not offered on clips — neither clip renderer has a per-layer backdrop
     pipeline for them.
   - `MediaJobLifecycleService.createPendingJob({ provider: 'chromium-ffmpeg', creditType: 'video_export', userId })`
     creates the `AIMediaJob` row; `DesignController.renderVideo` passes the authenticated requester
     and template-store renders pass the submission's `submittedByUserId`, so completion notices
     target that member. Template animated previews deliberately omit `userId` (system job,
     silent). Ordinary Designer exports send a bounded client-generated
     `idempotencyKey` per output attempt; `(organizationId, idempotencyKey)` is unique, and atomic
     create-or-return replays the same job instead of rendering or charging twice. A repeated pending
     request may republish its payload and deterministic event to recover an interrupted enqueue.
     The export dialog reuses the key after an id-less lost response, but mints a fresh key when
     retrying an accepted job that genuinely failed.
   - Payload stashed in Redis: `video-render:payload:<jobId>` (design) or
     `video-render:merge:<jobId>` (merge), `EX 24h`.
   - Dispatch: `inngest.send({ name: 'media/render', id: media-render-<jobId>-<minute> })` —
     the deterministic per-minute id dedups the initial dispatch against sweep re-enqueues.
3. **Worker function** — `apps/backend/src/inngest/functions/media-render.ts`: id
   `media-render`, `concurrency: { limit: getRenderConcurrency() }` (default 3). Calls
   `MediaJobsActivity.processRenderJob(jobId)`
   (`libraries/nestjs-libraries/src/inngest/activities/media-jobs.activity.ts`), which:
   - Renders only a `pending` job; a pending chargeable job gets `AIMediaJob.creditDueAt`
     before rendering. A `completed` job that still carries the flag is charged without
     re-rendering. The insert is keyed by `jobId` (`Credits.jobId` unique per `type`) and
     then clears the flag. The minutely `processPendingMediaJobs` sweep charges completed
     jobs that still carry it; legacy jobs never carry the flag, so they are not charged
     again.
   - Routes merge jobs to `processMergeRender`, design jobs to `processVideoRender`.
   - After a **confirmed-completed** render, charges one credit:
     `SubscriptionService.recordCredit(org, 'video_export', jobId)` — a plain insert,
     deliberately **not** transaction-wrapped (a ~5 s interactive-transaction timeout
     would abort a long render and silently skip metering). Only the invocation that
     performed the terminal completion compare-and-set charges; a render that lost to
     the stale-landing sweep skips its own charge. A terminal-`failed` after-read
     returns cleanly (the render recorded its own error; throwing would burn every
     Inngest retry re-reading the same failed status); only a non-terminal after-read
     throws, so a retry observes the eventual outcome. Neither path reaches the charge.
4. **Process** — `VideoRenderService.processVideoRender` / `processMergeRender`:
   - Design renders claim via a non-destructive `GET` of the payload plus an atomic
     `SET NX EX` marker `video-render:claim:<jobId>` (single winner; a losing duplicate
     runner skips silently and must **not** mark the job failed). A loser that finds the
     job still `pending` checks for a live runner via the progress key: fresh progress →
     skip; no/stale progress (`LIVE_RUNNER_PROGRESS_WINDOW_MS`, 60 s) → the holder
     crashed, so the stale claim + progress keys are deleted and the job re-dispatched
     instead of failed. Because `processing` is written only after the claim is won, the
     marker stores its acquisition time and a claim younger than the same 60 s window
     also counts as live — a duplicate that loses the race in that window reads
     `pending` and must not break the winner's claim. The payload key must
     survive the render — the `render-frame` route serves it to headless Chromium —
     so it is only `DEL`eted (with the claim key) in `finally` after the encode
     concludes, and only by the claim winner. Merge payloads have no route reader and
     still claim via Redis `GETDEL`, but first take a short-lived
     `video-render:merge-claim:<jobId>` `SET NX` marker (60 s). The marker makes a
     duplicate that loses `GETDEL` skip without touching the job, while a genuinely
     missing payload on a pending job fails with "No pending merge payload found".
     `processing` is written only after both the marker and the payload are won; the
     marker expires on its own so a crashed winner cannot strand the job. The shared
     workdir has the same ownership rule: only a runner that actually took the payload
     removes it, so a duplicate loser (even one that wins an expired marker) cannot
     delete the winner's assets, raw clips, mounts, or output.
   - Podman path (`isPodmanRenderEnabled()`): writes the spec into
     `renderWorkDir(jobId)` = `os.tmpdir()/postmill-render-work/<jobId>`, then
     `PodmanRenderService.run(workDir, spec, renderTimeoutMs)`.
   - In-process fallback: `FfmpegVideoEncoderService` (+ `ChromiumFrameCaptureService`)
     under `runWithRenderDeadline(renderTimeoutMs)` (`design-render/render-deadline.ts`).
     The deadline is a real cancellation, not a `Promise.race` that abandons work:
     the signal is aborted BEFORE the job fails, `captureFrames` closes the Chromium
     browser and rejects its strides, every ffmpeg/ffprobe child (`runFfmpeg`,
     audio probes, `mergeLocalFiles`) is SIGKILLed, and in-flight audio downloads
     abort. The encoder is handed a directory inside the job workdir
     (`renderWorkDir(jobId)/encode`) so its frame sequence/output is removable even
     when the encode settles after the deadline; the encoder also removes its own
     private `mkdtemp` dir on any failure/abort. The deadline waits (bounded) for
     the aborted work to unwind before the caller's `finally` deletes shared temp
     dirs, and a task that resolves successfully while the abort fires is still
     treated as timed out. The in-process merge path uses the same deadline around
     `mergeLocalFiles` (`getRenderTimeoutMs()`), so a hung trim/xfade/ffprobe child
     cannot outlive its failed job and the workdir cleanup that follows.
   - `renderTimeoutMs` = `max(getRenderTimeoutMs(), ceil(frames * 250ms * megapixels * scale²))`
     where `frames = ceil(durationMs/1000 * fps)` and `megapixels =
     (width * height)/1e6` of the unscaled canvas (1 MP fallback when unknown) —
     the capture loop's per-frame cost scales with frame area (~250 ms/MP/frame,
     calibrated on the prod host: ~480 ms/frame at 1080×1920 vs ~280 ms/frame at
     1080×1080, single page), so the env floor alone cannot fit long or
     high-resolution compositions.
   - **Parallel frame capture** (`ChromiumFrameCaptureService.captureFrames`): when
     `totalFrames > PARALLEL_CAPTURE_MIN_FRAMES` (150 — 5 s @ 30 fps, so a typical
     10 s social video parallelizes), capture runs on N pages inside
     ONE Chromium instance — N = `getCapturePageCount()` = `VIDEO_RENDER_CAPTURE_PAGES`
     if set (1 forces sequential), else **the conservative default
     `min(2, max(1, floor(cpus/2)))`** (parallel re-enabled after the stall hardening
     below). Hard cap `MAX_CAPTURE_PAGES` (8). Page i renders the frames where
     `frameIndex % N === i`; files are written under their GLOBAL index
     (`frame-%05d.png`), so the ffmpeg image2 pattern sees one contiguous sequence.
     Page setup (navigation + initial preload) runs SEQUENTIALLY so N pages never
     spike RSS at once — that setup spike was the suspected OOM behind the old
     multi-page stall. Videos AND images preload EAGERLY on every page: a hidden
     headless page cannot create a media pipeline at all — a `<video>` first given
     a src after its page has been hidden for a while never fetches a byte (the
     request parks in Chromium's network stack; networkState=2, readyState=0
     forever), so the old lazy per-frame video creation wedged the render at the
     first clip switch (`seekVideo` fail-fast: "still wedged after 3 consecutive
     seeks and a reload"). Setup is the one moment each page is guaranteed
     front-most, and seeks on an ALREADY-loaded element work fine while hidden.
     Belt-and-braces: `captureOneFrame` calls `page.bringToFront()` before each
     frame's evaluate so buffer re-fetches after a memory-pressure discard and
     the reload+reseek recovery path run on a visible page. Frames leave the
     page as CANVAS READBACK: `renderFrame` +
     `canvas.toDataURL('image/png')` run in ONE `page.evaluate` and the PNG is
     written host-side — never `Page.captureScreenshot`, which is compositor-based
     and pends forever on `hidden` headless pages (in headless Chromium only the
     front-most page is `visible`; that wedged page 0's first frame whenever
     N > 1 — the post-#172 production wedge — and is the likely mechanism behind
     the original #152 "one stride completes" stall). Fail-fast hardening: wedged
     video seeks resolve after a 5s timeout instead of hanging a stride
     (`seekVideo`) — but a wedged element that KEEPS timing out is no longer
     tolerated forever: consecutive wedged seeks are counted per element, after
     3 the element is reloaded once (`video.load()` + reseek), and a seek that
     still wedges after the reload THROWS so the render aborts fast instead of
     drawing stale frames at 10s/frame until the job timeout (clip videos also
     load with `preload='auto'` so the browser does not discard the buffer
     under memory pressure). Each frame's render+readback runs under a per-frame watchdog
     (`VIDEO_RENDER_FRAME_TIMEOUT_MS`, default 30s), a wedged frame is retried
     ONCE on a freshly set-up page before the render aborts, and a browser
     `disconnected` / page `error` (crash) listener rejects all in-flight strides
     immediately instead of burning the whole render budget. `onProgress` reports
     a GLOBAL completed count (monotonic). MEMORY: every page loads all clip
     media, so peak RSS roughly multiplies by N — the render pod is cgroup-capped
     (default 4 CPU / 8g, with `--memory-swap` pinned to the memory limit so the
     render pod gets ZERO swap allowance and cannot push the host into swap
     thrash; the degraded per-container split path pins it likewise).
   - **Real render progress** (`design-render/render-progress.ts` +
     `render-progress-throttle.ts`): the capture loop's `onProgress` is wired through
     `FfmpegVideoEncoderService` (`VideoEncodeOptions.onProgress`) to a throttled
     writer (every 10 frames or 2 s, whichever first, always the final frame) that
     lands `{frame, total, updatedAt}` at `video-render:progress:<jobId>` (`EX 1h`).
     In-process renders write Redis directly; the container worker (no Redis access)
     POSTs to `POST /media/designs/render-progress/:jobId?token=…` via `safeFetch`
     (same HMAC token guard as `render-frame`; throttled the same way; best-effort —
     a failed report never fails the render). The progress key is `DEL`eted with the
     payload/claim keys after the render concludes.
   - Cross-origin media: the frame page is served from the API origin but clip media
     typically lives on the app/uploads origin. The route sets a page-scoped CSP with
     `media-src`/`img-src 'self' https:` (helmet's default `default-src 'self'` would block the
     loads), and the frontend `/api/uploads` serve route sends
     `Access-Control-Allow-Origin: *` (public no-auth bucket) so `crossOrigin='anonymous'`
     canvas draws are not tainted/blocked. Both are required for a render to see its clips.
   - Remote visual media is pre-downloaded HOST-SIDE before frame capture
     (`design-render/render-assets.ts`, `preloadRenderMedia`): `processVideoRender`
     walks the composition (`collectCompositionMediaUrls`), downloads every
     off-origin `https:` clip/image via `safeFetch` into
     `renderWorkDir(jobId)/assets/` under the merge op's caps (500 MB/clip, 1 GB
     total), and rewrites the srcs to root-relative
     `/media/designs/render-asset/:jobId/:file?token=…` URLs BEFORE the render
     payload is re-stored — so the render-frame route AND the podman job.json both
     carry local URLs (the container reaches the host route over the pod bridge via
     `spec.baseUrl`, the same mechanism as render-frame). Streaming the CDN from
     in-container Chromium had every discarded-buffer seek become a remote range
     request (~10 s/frame stalls → job timeouts). A download failure fails the job
     fast — a required clip never renders black. Downloaded mp4-family clips
     (mp4/m4v/mov) are also remuxed to faststart in place
     (`ffmpeg -c copy -movflags +faststart`, temp file + atomic rename): a clip
     whose moov atom sits at the END of the file (typical of AI-generated mp4s,
     e.g. the Replicate CDN's ftyp/free/mdat/moov box order) wedges Chromium's
     `<video>` seek on its first frame and trips the seekVideo fail-fast. The
     remux is best-effort — ffmpeg missing or a failed remux logs a warning and
     keeps the ORIGINAL file (the render degrades to the pre-faststart behavior,
     it does not fail). The route
     (`DesignRenderFrameController.renderAsset`) is token-gated like render-frame
     (same HMAC job token, org id from the payload), serves only `asset-N.ext`
     names the preloader wrote, and supports single byte-ranges (Chromium seeks
     issue range requests). The frame page CSP keeps `https:` for legacy remote
     URLs and adds `'self'` for these same-origin assets (dev backends serve http).
   - Render assets never cross the load balancer: the capture page loads from the
     public `NEXT_PUBLIC_BACKEND_URL`, so on a multi-replica deployment an HTTP
     render-asset request could land on a replica that never downloaded the files
     (404 → failed render). `ChromiumFrameCaptureService.setupFramePage` therefore
     enables Puppeteer request interception on EVERY route-mode capture page
     (including the fresh page a wedged-frame retry builds) BEFORE navigating, and
     `interceptRenderAssetRequest` answers this job's
     `/media/designs/render-asset/:jobId/:file` requests straight from the LOCAL
     assets dir (`RenderRouteOptions.assetsDir`, default
     `renderWorkDir(jobId)/assets`; the Podman worker passes `/work/assets`). Malformed
     job ids/file names 404 without touching the network; another job's asset and
     a file missing locally `continue()` to the token-gated HTTP route, which stays
     the fallback; every other request continues unchanged. Single byte-ranges get
     206/416 via the shared `parseByteRange` (`render-asset-files.ts`, also used by
     the route), and a range response is clamped to
     `RENDER_ASSET_MAX_RESPONSE_BYTES` (8 MB) because `Fetch.fulfillRequest` ships
     the body base64 in one CDP message — Chromium requests the next range.
     `render-asset-files.ts` stays Redis/Nest-free (the worker imports it).
   - Fonts on the frame page: `buildFramePage` (`design-render/frame-page.ts`) injects
     catalog `<link>`s + org `@font-face` rules (`fontLinksForOutput`) AND explicit
     `document.fonts.load()` specs (`fontPreloadsForOutput`), awaited before
     `__FRAME_API` is announced. `document.fonts.ready` alone is insufficient — the
     faces load lazily on first canvas `fillText`, so the opening frame(s) painted a
     fallback face and the real font popped in mid-video (prod-observed).
   - Silent-audio fallback: a composition with no audible clips still exports an audio
     stream — the encoder substitutes `-f lavfi -i anullsrc=cl=stereo:r=44100` for the
     mixed WAV and always passes `-c:a aac|libopus -shortest` (never `-an`) for
     mp4/webm, because players/platforms treat video-only files inconsistently.
   - Stores the artifact via `MediaJobLifecycleService.completeJobWithBuffer` (org
     storage, mime/metadata, thumbnail); on error marks the job `failed` (error truncated
     to 1000 chars), reports to Sentry (`subsystem: video-render`), and removes the
     workdir in `finally` only when this runner owns the claim — a duplicate loser leaves
     the winner's shared workdir untouched.
5. **Safety-net sweep** — `apps/backend/src/inngest/functions/media-jobs-poll.ts`
   (`media-jobs-poll`, every minute, `concurrency: 1`) →
   `MediaJobsActivity.processPendingMediaJobs`: re-enqueues **stale** still-pending local
   renders (past `STALE_RENDER_MS`, so jobs merely queued behind the concurrency cap are
   left alone), fans out `media/poll-job` events for external-provider jobs, and — when
   Inngest is disabled — renders inline under a host semaphore holding the same 3-cap
   with a per-job timeout. Before the sweep it reclaims rows stranded in the transient
   `landing` completion state: if the interrupted completion already wrote a File (looked
   up by its `mediaJobId` metadata), the job is finalized from that artifact instead of
   re-rendering, its `video_export` credit is recorded once through the job-scoped
   idempotent credit path under the same completion compare-and-set (clearing
   `creditDueAt`; local renders only; template previews stay free), and a Designer
   export's stored poster choice (custom path + timestamp)
   is re-applied; a design render with no stored artifact is reset to `pending` so it is
   re-enqueued from its Redis payload, whose re-dispatch breaks the crashed runner's stale
   claim; a merge render with no stored artifact is failed with a clear "interrupted while
   saving" message because its payload was consumed by GETDEL and cannot be re-rendered
   (a failed artifact lookup leaves the merge row in `landing` for the next sweep instead,
   since the File may exist); other providers return to `processing` for the poll path,
   while a buffer job that stored nothing and has no provider reference (slide/caption/
   transcript) is failed immediately with an actionable message instead of waiting for the
   24 h timeout (a failed artifact lookup leaves it in `landing` for the next sweep).
   The live completion finalizes from `landing` or from any non-completed state the
   sweep may have moved a slow upload to (`pending`, `processing`, `failed`), so a slow
   run still lands its finished output; a run that loses to a sweep that already
   completed the row skips its notification and its `video_export` charge — exactly one
   path owns the completion and bills for it. Local renders stuck in
   `processing` (a crashed runner never
   ran its own fail path) are failed once they exceed their wall-clock budget — the same
   `computeRenderTimeoutMs` the runner enforces, derived from the surviving Redis payload
   (env floor when it is gone) — plus a 60 s grace, so the status poller stops waiting
   and the user can retry. The failure write is an atomic `processing → failed` claim,
   so a render that finished after the sweep sampled it keeps its completed outcome
   instead of being overwritten. The sweep selects at most `ceil(limit/5)` jobs per organization
   across the **whole** eligible queue (a DB-side `ROW_NUMBER() PARTITION BY
   organizationId`), then fills any leftover slots oldest-first — no fixed oldest-first
   candidate window, so one org's backlog can never push another org's poll-dependent jobs
   out of the sweep.

## Podman worker path

- `libraries/nestjs-libraries/src/media/design-render/podman-render.service.ts`
  (`PodmanRenderService`): writes `<workdir>/job.json`, runs
  `podman run --rm --name postmill-render-<jobId>-<suffix> --pull=never` with the
  workdir mounted and cgroup caps (cpus/memory), in a shared pod for an aggregate cap.
  Before the first run it preflights `podman image exists <image>` and caches a present
  image. Only exit 1 counts as missing: that throws `RenderMisconfiguredError` (image,
  backend user, documented build command) before any container is created or run, is
  logged once per process, and is re-probed on the next job — building the image takes
  effect without a backend restart. A `podman run` that fails with `image not known` (the
  image was removed after a successful preflight) also clears the cached present image,
  so the next job probes again. Other probe failures (storage error, spawn failure,
  timeout) surface as ordinary errors, not as a missing image. The caller stores the
  generic `RENDER_UNAVAILABLE_MESSAGE` on the job and reports at most one
  fixed-fingerprint `captureMessage` — never `captureException` per job.
  On wall-clock timeout the podman CLI client is SIGKILLed AND the named
  container is best-effort `podman kill`ed before the error is thrown —
  otherwise the detached container keeps running and the caller's workdir
  cleanup yanks /work from under it (late ENOENT + a spurious second error).
- **Container entrypoint:** `apps/backend/src/media-render-worker.ts` — a DI-light CLI
  (`node media-render-worker.js /work/job.json`), no Nest bootstrap; instantiates
  `FfmpegVideoEncoderService`/`ChromiumFrameCaptureService` directly for `design` and
  calls `mergeLocalFiles` for `merge`; writes artifacts to `<workdir>/out/`. During
  `design` captures it also reports progress over HTTP
  (`POST /media/designs/render-progress/:jobId`, throttled) — the container has no
  Redis access.
- **Job spec contract:** `media/design-render/render-job-spec.ts` —
  `DesignRenderJobSpec` / `MergeRenderJobSpec` (`RenderJobSpec`), `RENDER_OUTPUT_DIR`,
  `RENDER_THUMBNAIL_NAME`, `renderOutputName`. Dependency-free by design; both host and
  worker import it. Keep the two sides in lockstep when changing it.
- **Image:** `docker/Containerfile.render` —
  `podman build -f docker/Containerfile.render -t localhost/postmill-render:latest .`
  The prod deploy script (`ops/scripts/deploy-app.sh`) rebuilds the image automatically
  whenever the deployed diff touches `libraries/nestjs-libraries/src/media/design-render/`,
  `apps/backend/src/media-render-worker.ts`, or the Containerfile — a manual rebuild
  after those changes is no longer needed (a stale image once kept serving pre-hardening
  capture code and wedged renders that the merged code had already fixed).
- The in-container Chromium resolves the render route/assets against `spec.baseUrl`
  (`NEXT_PUBLIC_BACKEND_URL`/`FRONTEND_URL`); `options.renderToken` comes from
  `mediaJobWebhookToken(jobId, orgId)` (`media/media-job-token.ts`).

## Configuration

`libraries/nestjs-libraries/src/media/design-render/render-config.ts` — read from
`process.env` per call (tunable without rebuild):

| Env | Default | Meaning |
|---|---|---|
| `VIDEO_RENDER_CONCURRENCY` | `3` | Inngest function concurrency cap |
| `VIDEO_RENDER_PODMAN_ENABLED` | off | truthy → container path |
| `VIDEO_RENDER_TIMEOUT_MS` | `120000` | Render wall-clock floor (both paths); scaled up with frame count × frame pixel area (250 ms/MP/frame) |
| `VIDEO_RENDER_CAPTURE_PAGES` | `min(2, cpus/2)` when frames > 150 | Parallel capture pages (one browser); `1` = force sequential (rollback); hard cap 8. Passed through to the render container. |
| `VIDEO_RENDER_FRAME_TIMEOUT_MS` | `30000` | Per-frame capture watchdog (evaluate+screenshot); a wedged frame fails the render fast. Passed through to the render container. |
| `VIDEO_RENDER_PODMAN_BIN` | `podman` | Binary |
| `VIDEO_RENDER_IMAGE` | `localhost/postmill-render:latest` | Worker image |
| `VIDEO_RENDER_POD` | `postmill-render` | Shared pod (aggregate cgroup) |
| `VIDEO_RENDER_CPUS` / `VIDEO_RENDER_MEMORY` | `4` / `8g` | Per-container cgroup caps |
| `VIDEO_RENDER_NETWORK` | `bridge` | `host` is opt-in and defeats the container's network isolation (SSRF surface) |
| `VIDEO_RENDER_SPLIT_FALLBACK` | on | Split-render fallback toggle |

Related: `DEV_DISABLE_VIDEO` (`feature-flags.service.ts`, flag key `video`) skips
video-generation adapter registration at dev boot — it does **not** gate this render
pipeline. `NEXT_PUBLIC_BACKEND_URL` / `FRONTEND_URL` feed `baseUrl()`.

## Key rules

- Edit as Video conversion lives in `DesignVideoConversionService` and the `preserveContent` branch
  of `ai-designer/util/image-doc-to-video.ts`. Source pages become sequential, full-duration scene
  clips with markers; tracks preserve back-to-front source order and hidden/locked state. Unsupported
  constructs are baked to internal `design-asset` PNGs and returned in the summary. Independent bakes
  are alpha-trimmed to their painted bounds (including effects), while backdrop/background bakes stay
  full-canvas. A conversion is capped at 200 bakes; pending idempotency claims expire in 15 minutes,
  completed responses in 24 hours. Never reintroduce
  the AI mapper's type-bucket ordering or clip slicing into this path, and never bypass the existing
  track/clip/180-second bounds to make a conversion succeed.
- **Video canvas backgrounds use `VideoOutput.bg`.** The Inspector and headless `setOutputBackground`
  op write the optional-additive structured background without adding a flat `background` field to
  strict video outputs. The Konva canvas, poster projection and frame renderer all prefer a
  `bg.type === 'color'` value for the solid base; the frame renderer then falls back to legacy
  `output.background` and finally black. Image/gradient backgrounds paint over that base and textures
  remain overlays. `seedVideoOutput` carries `bg` into added video formats.
- Render code lives in `libraries/nestjs-libraries/src/media/design-render/` (service,
  encoder, frame capture, Podman runner, config, spec). The controller stays thin; new
  render ops extend `RenderJobSpec` + the worker CLI + `processRenderJob` routing
  together.
- Video text layout is canvas-authoritative and shared through `designer-doc/video-text-layout.ts`.
  The injected frame script must use `videoTextLayoutSource()` (paragraphs, long tokens, box overflow,
  one-fontSize line height, middle baselines, all four alignments and reveal prefixes), never a local
  wrapper or top baseline. `fontSize` is a numeric keyframe channel like geometry. Doc v10 `fontStyle`
  is part of the canvas font shorthand in Konva, `drawVideoText`, captions, and poster projection;
  italic catalog faces must be included in `fontLinksForOutput` and `fontPreloadsForOutput`. Shape
  gradients use injected `buildStyleGradient`; doc v9 `fillGradient`/`align` also project through
  `video-poster.ts`. Shape strokes use the existing flat `stroke`/`strokeWidth` fields: explicit zero
  suppresses non-line outlines in preview, poster, and frames, missing non-line stroke color never falls
  back to fill, and lines retain their separate color/2px fallbacks. The Konva preview omits a shape's solid `fill` whenever gradient stops exist —
  Konva's default `fillPriority: color` otherwise paints the solid and hides the gradient. Rect clips
  accept scalar or `[tl,tr,br,bl]` radii through injected `cornerRadii`
  and Canvas `roundRect` — never coerce a tuple to a scalar. Doc v10 `groupId` is editor/reflow
  metadata, not a nested render container: it is format-local, remapped on duplicate/paste/seed, and
  grouped clips reflow through one shared bounding box. `originId` linked-variant semantics are
  unchanged, and renderers require no group-specific draw path.
- Visual clip crop/fit geometry is shared through `designer-doc/media-geometry.ts` and injected with
  `mediaGeometrySource()`. Preview (including the filtered canvas branch) and frame export must use
  the same source/destination rectangles. Absent `fitMode` means aspect-preserving `cover`; only
  explicit `fill` stretches. Crop edits carry `naturalWidth`/`naturalHeight`/`fitMode`/`focalPoint`
  through the clip adapter rather than consulting the image-only cache.
- Never bypass the composition bounds (`validateVideoComposition`, 180 s cap) — they are
  the resource-DoS boundary for attacker-controlled compositions. The cap lives in THREE
  lockstep places (`MAX_DURATION_MS` in video-render.service.ts, `MAX_VIDEO_DURATION_MS`
  in designer-doc.limits.ts, the frontend store clamp) — `designer-doc.drift.spec.ts`
  fails if they drift apart.
- Keep the idempotency invariants: `pending`-only gate in `processRenderJob`, the
  single-winner claim in the processors (`SET NX` marker for design renders — never
  delete the payload key before the encode concludes; `GETDEL` for merges),
  deterministic per-minute event ids, credit charged once after
  confirmed completion. Do not wrap the render+charge in an interactive transaction.
- Org-scope every status/artifact read (`getJob(orgId, jobId)` pattern); the Inngest
  entry points are job-id-only by necessity but must re-scope immediately.
- Merge clips are resolved from storage **host-side** (`resolveClipsToFiles`) — storage
  credentials never enter the render container. Each `fileId` clip must be read through
  its File's persisted provenance
  (`StorageService.resolveAdapterForFile(file, orgId)`), exactly like any other media
  read; the platform base adapter is only the fallback for files whose
  `storageProviderId` is `NULL`. Never resolve a clip File from folder ancestry
  (`resolveAdapterForFolder(file.folderId, orgId)`) — folder ancestry is not required for
  an ordinary media read and can select a different provider from the one holding the
  bytes after a file is unfiled, moved, or its former folder is detached, causing a failed
  merge or a read from the wrong backend. Design-render remote visual media is
  likewise pre-downloaded host-side (`render-assets.ts`) into the mounted workdir and
  served to the in-container Chromium by request interception from `/work/assets`
  (token-gated `render-asset` route as fallback) — never hand the container a remote
  clip URL to stream.
- `mergeLocalFiles` probes each clip for an audio stream before building the filtergraph.
  A video-only clip is fed through generated `anullsrc` silence; never reference `[i:a]`
  unconditionally — ffmpeg aborts the whole merge with “Stream specifier ':a' … matches
  no streams”.
- `VIDEO_RENDER_NETWORK=host` weakens container network isolation; treat as a security
  decision, not a convenience flag.
- A missing render image is a server misconfiguration, not a per-job render failure. Keep the
  `podman image exists` preflight and `--pull=never`: cache only a present image, treat only
  exit 1 as missing, and re-probe on the next job so building the image takes effect without a
  restart (log it once per process). A `run` that reports `image not known` clears the cached
  present image so the next job probes again. A missing `localhost/postmill-render:latest` must fail fast
  with `RenderMisconfiguredError`, store the generic `RENDER_UNAVAILABLE_MESSAGE` on the job,
  and produce at most one fixed-fingerprint Sentry `captureMessage` — never a
  `captureException` (or raw podman stderr) per job.
- When touching the container contract (`render-job-spec.ts`, worker CLI), rebuild the
  `postmill-render` image; host and worker are versioned together.
