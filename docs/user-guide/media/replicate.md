# Replicate

**Replicate** (`/media/replicate`) is a bespoke, native generative media workspace — not built on
the generic Studio Kit — that runs models on [Replicate](https://replicate.com) using your own API
token. It covers 19 generation categories across image, video, and audio in one page, plus a
speech-to-text mode and two native editors (mask painting, video merge) and a canvas meme tool.

## Categories

| Category | Medium | Execution | Typical use |
|---|---|---|---|
| Text to Image | Image | Sync | Generate photos, illustrations, or concept art from a prompt. |
| Image to Image | Image | Sync | Transform or restyle an existing image. |
| Remove Background | Image | Sync | Remove the background of an image. |
| Upscale | Image | Sync | Increase resolution of an existing image. |
| Restore | Image | Async | Restore an old or degraded photo. |
| Inpaint | Image | Sync | Edit a painted region of an image with a mask. |
| Meme Generator | Image | Local (canvas) | Add draggable text layers to an image and export a PNG. |
| Text to Video | Video | Async | Generate a video from a prompt. |
| Image to Video | Video | Async | Animate an existing image into a video. |
| Video to Video | Video | Async | Transform an existing video with a style or effect. |
| Video Upscale | Video | Async | Increase resolution of an existing video. |
| Video Background | Video | Async | Remove/replace a video's background (matting). |
| Caption Video | Video | Async | Add burned-in captions/subtitles to a video. |
| Merge Videos | Video | Local (server-side ffmpeg) | Combine up to 6 clips with transitions into one MP4. |
| Text to Speech | Audio | Async | Convert text to spoken audio. |
| Text to Music | Audio | Async | Generate music from a prompt. |
| Music to Music | Audio | Async | Transform or extend an existing music clip. |
| Voice Clone | Audio | Async | Clone a voice from a short audio sample. |
| Speech to Text | Audio → Text | Sync | Transcribe an audio file to text. |

The **Inpaint** category also lists **Bria Eraser**, which removes the masked area and fills it
from the surroundings without a prompt. The [Designer](./designer)'s **Magic Grab / Select Subject**
always uses Bria Eraser on Replicate to reconstruct the background behind the subject.

Background removal defaults to **Bria Remove Background** for higher-quality subject masks when the image is reachable by URL. Inline uploads use **851-labs Background Remover**, which accepts image bytes directly. An organization's explicit background-removal model default still takes precedence.

Every run uses the org's own Replicate token, configured in **Settings → Content → AI Media**
(**Test connection** there is free — it lists `GET /v1/models` and never runs a prediction). The
category and model allowlist is curated server-side — Replicate hosts far more models than are
exposed here. Current video line-up: **Veo 3.1** (`google/veo-3.1`, which replaced the retired
`google/veo-3`), **Video-01**, **Seedance 1 Pro**, and **Kling 2.5 Turbo Pro**
(`kwaivgi/kling-v2.5-turbo-pro`, in both Text to Video and Image to Video — the discontinued
`kling-v2.1` / `kling-v2.1-master` are gone); Video to Video runs `wan-video/wan-2.7-videoedit`;
Video Background offers `lucataco/rembg-video` (general objects, the default) and
`arielreplicate/robust_video_matting` (people only).

Under the **Model** dropdown the studio shows curated capability notes for the selected model
(for example "No audio track", or that text rendered into a video is baked in and may contain
spelling errors — add text in the Designer instead). Prompt fields carry an **Enhance** action that
rewrites the prompt with your workspace's AI provider (it needs AI configured under
**Settings → AI**). Over-long prompts are truncated server-side to each model's upstream limit
rather than failing the paid job: 1,024 characters for Veo 3.1, 2,000 for Seedance 1 Pro, 2,500 for
Kling 2.5 Turbo Pro, and 300 for Riffusion.

When Replicate is your workspace's **image-to-image** model default, [AI Designer](./ai-designer)
can also condition its generated imagery on a reference image — supported for
`black-forest-labs/flux-kontext-pro` and `black-forest-labs/flux-dev`. Another image-to-image
model cannot take the reference, so a reference-guided AI Designer image fails instead of being
replaced by text-to-image or stock.

## Video duration and image inputs

Duration controls follow the selected model instead of adding timing or aspect instructions to your
prompt:

- **Veo 3.1:** 4, 6, or 8 seconds (8 by default), in both Text to Video and Image to Video.
- **Video-01:** approximately 6 seconds, fixed by the model. There is no duration setting to submit.
- **Seedance 1 Pro and Kling 2.5 Turbo Pro:** 5 or 10 seconds (5 by default).

Image inputs have distinct roles. **First frame** supplies the starting image; **Last frame
(transition)** supplies the ending image for a transition. Veo also accepts **Subject/style
references** as an ordered selection of one to three images. Reference mode requires 16:9 and 8
seconds, and cannot be combined with a last-frame transition. Clearing every reference turns
reference mode off.

---

## Warm vs community models and cost badges

Each category lists only its curated, runnable models, grouped in the **Model** dropdown with the
price shown next to each name:

- **Instant (official)** — warm models pre-loaded by Replicate. They start fast and are
  output-priced, so the cost bar shows a fixed estimate before you click **Generate**.
- **Community (may cold-start)** — models priced by compute time (shown as *usage-billed*). They
  may cold-start, and the cost bar shows a usage-based estimate instead.

Select a model to reveal its dynamic input form, generated from the model's own schema. Required
fields are marked; optional fields can be left at their defaults.

---

## Save-folder requirement for async jobs

Every category marked **Async** above runs in the background. Before generating, choose a **Save
folder** in the Files library — **Files root…** is a valid choice — and the finished asset imports
into that destination automatically when the job completes. Until a destination is chosen,
**Generate** stays disabled.

**Sync** categories (image generations, plus Speech to Text) complete immediately. If Replicate
ends up queuing a sync prediction anyway, the studio silently falls back to registering an async
job and polling until completion — the same save-folder rule applies.

---

## Speech to Text — Copy + Download only

**Speech to Text** runs synchronously and returns the transcript inline. You can:

- **Copy** the full text to the clipboard.
- **Download** the transcript as `.txt` or `.srt`.

Transcripts are not saved to Files and do not consume media credits.

---

## Inpaint mask painter

The inpaint workflow has two inputs:

1. **Source image** — pick an image from Files or provide a public `https` URL.
2. **Mask** — paint over the area you want to change with the brush tool. Use the eraser to refine.
   The exported mask is a black-and-white PNG where white pixels are the region to regenerate.

Adjust the brush size, then click **Use this mask** to return to the generation form. The source
and mask are sent together to the selected inpainting model.

---

## Video merge

The merge editor combines up to 6 clips into one MP4:

1. Click **Add clip** and choose a video from Files or paste a public `https` URL.
2. Re-order clips by dragging the list items.
3. Pick a transition and duration for each gap between clips.
4. Select a save folder and click **Merge**.

Clips do not need an audio track. When a clip has no audio, the merge fills that clip with
silence, so you can combine video-only screen recordings with narrated clips in one video.

The job runs server-side via ffmpeg. When it completes, the merged video appears in the selected
Files folder and can be opened directly from the result panel.

---

## Meme generator

The meme editor is a native canvas tool:

1. Pick a base image from Files or a public `https` URL.
2. Add draggable text layers, each with its own font, size, color, outline, and style
   (bold/italic).
3. Drag text to position it on the canvas.
4. Click **Export** to save the meme as a PNG to Files, then **Open in Designer** to refine it
   further.

---

## Related docs

- [Media Studios](./index) — the shared render-queue/hand-off flow used by other studios.
- [Media Library](../media-library) — folder tree, uploads, and storage routing.
- [AI Tools](../ai-tools) — text generation, brand voice, and spend controls.
- [Settings](../settings) — configuring the Replicate media provider.

---
> Verified against v1.7.0
