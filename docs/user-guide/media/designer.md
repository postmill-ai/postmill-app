# Designer

The **Designer** (`/media/designer`) is Postmill's manual canvas editor, built on **Konva /
react-konva** — it is not Polotno. It's the one Platform-section tool with no header in the nav
rail, and it's the target every other studio's **Edit in Designer** button hands off to.

## Two modes

| Mode | Use | Output |
|---|---|---|
| **Static canvas** | Images, text, shapes on a single frame. | PNG / JPEG / WebP / transparent PNG / PDF / SVG. |
| **Video timeline** | Multi-track video composition. | MP4 / WebM / GIF / animated WebP. |

Animated **GIF and animated WebP export only exist in video mode** — static mode flattens the
canvas to a single frame, so those two formats aren't offered there.

A new session always opens a required **Start a design** dialog (no silent blank-canvas default):
open something from **Recent Designs** or **Templates**, or start fresh. **New Photo** lets you pick
one or more channel-preset sizes (or a **Custom size…**) — each becomes a linked output tab.
**New Video** takes one format to start; more video formats can be added later as output tabs.
A new design is named after its first format and today's date (for example `Instagram Post · Dec 9`)
and is saved automatically on your first edit — an untouched blank canvas is never saved.

The design name in the top bar is editable in place, and a status beside it shows **Saving…**,
**Unsaved changes**, **Saved · just now** (or how long ago), or a failed-save warning. Above the name,
the design's folder (**No folder** by default) and **Move to folder** file the design into one of your
Files folders. To return to the start screen, select the Postmill logo (**Back to designs**) in the top
bar, or use **File ▸ Back to designs** or the command palette: the design is saved first, and if it
still has unsaved changes you are asked before they are discarded.

## Formats, pages and versions

- **Output tabs** — a design can carry several formats (sizes) at once. The **Add format** card adds
  another size; linked elements stay in sync across formats. When an image design has linked formats,
  a **This format only** / **All formats** switch beside Add format sets the editing scope for
  whichever format is active: **All formats** (the default) adds and edits matching elements in every
  linked format, while **This format only** keeps edits on the active format without changing any
  existing element links. A card's **⋮** menu offers the same choice as **Unlink edits between
  formats** / **Link edits across formats**. Delete removes an element from the current format only,
  and frozen formats stay unchanged. Deleting a group removes its contents with it, locked layers (and
  groups that contain one) are kept, and deleting several layers is one Undo step. The card menu also renames or resizes
  the format. Custom sizes start with a **Custom size** name, numbered when needed, and show their
  dimensions underneath. Remove is available on the selected or hovered card and shows an **Undo**
  action immediately after removal. Right-click a format or use its three-dot menu to resize, remove,
  **Duplicate linked**, or **Duplicate independently**. Duplication keeps the same dimensions and every
  page or timeline clip without reflow, and one Undo removes the copy. Choose **Independent
  copies** when adding repeated dimensions that should be edited separately. A new element on page
  1 is added to the linked formats; it stays on the current format while **This format only** is
  selected or the format is an independent copy. Linked formats remain
  the default. A format card shows a **Needs a check** dot when it has overlapping or overflowing
  text, content under a platform overlay (such as **Text is under the profile photo area** on a
  LinkedIn banner), or linked elements missing from it; open its **⋮** menu to see the findings, and
  choose **Add missing elements** to restore absent linked elements in one Undo without moving
  existing ones. Grouped presets include 1080×1350 portraits for Instagram, Facebook, LinkedIn, and
  Threads, plus Facebook and LinkedIn squares. **View → Safe Zones** shows approximate platform UI
  regions scaled to the active format: shaded areas may be covered, so keep important content outside
  them. Custom and other formats without platform regions show an unshaded 5% title-safe outline.
  These guides are editor-only and never appear in exports; custom dimensions remain available.
  AI Designer and Add format keep copy out of actual overlay regions. Feed header/action regions are
  visual guides only and do not change layout; a side without an actual overlay retains its generic margin.
- **Freeze a format** — select the snowflake on an output tab to prevent canvas, Inspector, page,
  timeline, resize, and incoming linked edits to that output. Other formats remain editable. You can
  still switch to a frozen output, export it, and copy clips, audio keyframes, or visual animation
  for use elsewhere; pasting into the frozen output remains blocked. Frozen tabs show a neutral
  **Frozen** label beside their dimensions; only the selected format is highlighted. Duplicating a frozen format creates an editable copy. Select the
  snowflake again to unfreeze; this is separate from locking an individual layer or timeline track.
- **Copy and paste** — copying a group includes its contents. Paste into another format scales the
  selection with the target's text and layout rules while preserving crops, focal points, rotation,
  and relative ordering. Right-click **Paste** centers the selection at the clicked canvas point,
  including when zoomed or panned; keyboard **Ctrl/Cmd+V** keeps the usual offset. Either paste is one
  Undo step.
- **Pathfinder** — select two or more unlocked shapes, paths, or icons to Unite, Minus Front,
  Intersect, Exclude, Divide, or Outline them in selection order. The whole operation is one undo
  step. Disjoint regions are preserved as separate paths, and a region enclosed by another (a hole,
  such as Minus Front cutting through the middle of a shape) becomes one compound path with that hole.
  If the shapes cannot be combined, a warning appears and the design is left unchanged.
- **Pages and Carousel** — image outputs can hold multiple pages (up to 20 per output). Open **View
  → Pages / Carousel** and choose a view; adding or duplicating a page or multi-page format opens the
  strip automatically without making it always visible on later single-page designs. Right-click a page
  or use its three-dot menu to move it earlier or later, duplicate, rename, or delete it. Both use the
  same slides, with selection, reorder, duplicate, delete, and one Undo per operation. **Carousel**
  shows a side-by-side filmstrip with an Add button after every slide; deleting slide 1 promotes the
  next slide. Page selection is preserved in the export dialog, raster exports create one file per
  selected slide, and PDF export combines an output's pages into one file.
- **Versions** — **File ▸ Save version…**, or **Save version** at the top of the **Versions** panel,
  saves the design and then snapshots it; the panel lists manual and automatic snapshots. **Preview** compares the current design with a saved version before you
  restore it; missing thumbnails are rendered on demand for both image and video designs. Restoring
  first saves an automatic safety snapshot and adds one **Restore version** entry to History, so Undo
  returns to the design as it was; previewing alone never changes the design.
- **History** — each entry is named after the edit it records (for example **Add text** or **Convert
  to outlines**). A **Current** badge marks the state you are on, and a **Saved** badge marks the
  last saved state.
- **Templates** — **Save as Template** stores the current design (image or video) as a template;
  **Browse Templates…** filters templates by category and organises them into folders. Applying a
  video template switches the design to video mode (and vice versa).
- **Design files** — **File ▸ Export .pdesign…** bundles the *saved* design and all its assets into
  a portable `.pdesign` file (an async job). If the canvas has unsaved changes, export asks you to
  save first rather than shipping an older revision. **File ▸ Import
  Design File…** — or **Import .pdesign** in the Start a design dialog — opens a `.pdesign` or raw
  `.json` design file as a **new** design. Reopening preserves editable layers and effects and waits
  for the document's fonts before laying out text. Preview thumbnails are generated for image and
  video designs, including designs that use remote stock videos.
- **Galleries** — Recent Designs and Templates use compact S/M/L grids with search and Newest, Name,
  or Recently opened sorting. Template category/folder filters and totals come from the organization-scoped
  catalog. Template cards carry a compact **Apply** button plus **Preview** (eye) and **⋯** buttons; the **⋯**
  menu holds **Bulk Create from this template** (image templates) and **Move to folder…**. **Preview**
  renders a sharp view of each of the template's formats (a video template shows its first-frame poster). Recently opened is per user;
  opening a design or applying a template records it. Bulk Create
  batches appear as navigable groups rather than duplicate cards, with source context and **Back to batch**
  links preserved across reloads.
- **Edit as Video** — converts a static design into a separate video design, leaving the source and its
  previews unchanged. Choose scene timing; every output/page becomes a sequential scene with editable
  supported layers and preserved z-order. Unsupported constructs are retained as internal raster fallbacks,
  and the conversion summary identifies them.
- **Sharing and review** — **Share** offers an organization-only team link with **Can edit** or a
  read-only **Can view** preview. A separately enabled client link shows the latest saved design without
  requiring an account; set its expiry, allow comments, and review first-approval-wins client approval and
  feedback in the dialog. Disable the client link to revoke access. Public previews expose rendered pages
  or video posters, not the editable document. Real-time collaboration is a separate team-editing switch.

## Workspace panels

On desktop, the right panel has **Inspector**, **Layers**, **Elements**, **Brand**, and **AI** tabs.
It docks beside the canvas rather than covering it, so the canvas, crop handles, and selection
toolbar stay clear of it; **Hide panel** collapses it, and the labeled **Properties** button at the
canvas edge brings it back on the same tab. The canvas is sized and fitted to the space beside the
panel, and the zoom, percentage, and **Fit** controls sit at the bottom-start corner of the visible
canvas. Tabs that do not fit move into an overflow menu.
Elements browses Photos, Videos, Vectors, Icons, Stickers, and Audio: click an asset to center it on the
canvas, or drag it onto the canvas to center it on the drop point. Video and audio require a video design;
in an image design, animated stickers insert their static thumbnail instead of changing the design mode.
Your explicit tab choice stays active during selection, multi-select, and rename. Elements, AI, and Brand
mount when first opened, then stay mounted while hidden so searches, generated results, and in-flight work
survive tab changes and collapse. Your active tab and collapsed state are remembered per organization, and
Expand restores that tab. On phones and tablets, Inspector starts closed so the canvas stays visible. The
tool rail's Brand button and **Tools ▸ Workspace** open the same surfaces. **History** and **Versions**
are beside Undo/Redo, **Templates** is beside Save, and View is reserved for zoom and display settings.
History, Versions, and Template Fields retain their movable floating panels.

The **Layers** panel has a pinned toolbar, on desktop and in the mobile sheet, with **Blend mode**,
**Opacity**, and labeled **New**, **Adjust**, **Effects**, **Mask**, **Clip**, **Group**,
**Link**/**Unlink**, and **Delete** commands. Each command has a tooltip, and an unavailable one
explains why (for example, a frozen format or a locked selection). Rows show image thumbnails and
readable layer names, and each row has its own delete button. A layer locked through its group is
marked **Locked by parent group**. A selected group is outlined with a dotted border on the canvas
and in its row.

With no layer or clip selected, the Inspector shows the active canvas settings. Image and video
designs both offer **Background** color presets and a **Custom color** picker, including the active
Brand Kit palette when brand enforcement allows it. Video canvases default to black. Background
changes are undoable, saved with the design, included in previews and exports, and preserved when
adding another format. Image designs also offer canvas dimensions and gradient, image, and texture
backgrounds; video designs keep the output duration beside the solid-color controls.

## Video timeline

The timeline supports eight track types: **video, image, text, shape, paint, caption, audio, and
sticker**, up to 40 tracks, with a composition limit of **180 seconds**. Audio waveforms and video
filmstrips are drawn client-side so you can see content while trimming. Rendering runs server-side
via headless Chromium + FFmpeg.

- **Workspace layout** — **Compact** reduces track heights, gives the reclaimed space to the
  canvas, and widens the label column for its controls; Comfortable keeps the original time width.
  Use a track's chevron to collapse or restore it, or **Collapse all** / **Expand all** to
  change every track together. Collapsing never deletes, hides, or deselects a clip. The timeline's
  top separator resizes it by dragging, or focus it and use **Arrow Up/Down**; **Home** and **End**
  select its minimum and maximum sizes. Density, collapsed tracks, panel collapse, and height are
  remembered per organization. On mobile, the timeline starts collapsed and uses the existing
  wrapping controls rather than the desktop splitter.
- **Tracks** — add tracks with **+ Track**, or drag a clip below the last track to create a new one.
  Tracks can be renamed, muted, locked, hidden, and collapsed. A dropped clip snaps into the nearest free gap on
  the target track; if there is no room it is rejected rather than overlapping (hold **Alt** to keep
  an intentional overlap).
- **Editing** — use the transport's **Split clip**, **Duplicate clip**, and **Delete clip** icons,
  or split at the playhead (**S**), trim, freeze frame (**Ctrl+F**), and ripple delete
  (**Shift+Delete**). Split is enabled only inside a selected, unlocked clip with room on both
  sides. The duration stepper beside the timecode sets 1–180 seconds. **Motion Path** in the clip
  Inspector records a custom route by dragging the clip through the canvas. Drag its points to edit,
  click a segment to insert a point, or right-click a point to delete it. For touch or keyboard
  editing, select a point on the canvas or with the Inspector's **Path point** menu, then choose
  **Delete selected point**. Path easing and optional **Rotate with path** share the clip's duration;
  recording and each edit are one Undo, and paths save, reload, and export with the clip. Changing clip
  duration rescales path-point timestamps, while ordinary existing keyframe timestamps stay unchanged
  (except the existing exit-preset behavior). Split preserves the rendered path, including its easing
  and rotation, on both sides of the cut. Multi-select (Shift/Ctrl/Cmd-click
  or marquee, on both canvas and timeline), copy/paste, timeline markers, zoom, and loop playback are
  also available. Canvas drag, resize, rotation, arrow-key nudge, and Delete apply to all selected
  visible clips as one undo step. **Ctrl/Cmd+G** groups selected clips and **Ctrl/Cmd+Shift+G** ungroups
  them; grouped members select and move together, stay grouped after save/reload, and keep their
  relative layout when another format is added. Locked tracks cannot be moved or deleted.
- **Transitions** — cut, fade, dissolve, slide, wipe, zoom, and blur between clips.
- **Clip inspector** — exact clip **Start**, **End**, and **Duration** fields in seconds (separate
  from the whole-output duration stepper), speed and speed ramps, reverse, volume (keyframable),
  fade in/out, auto-duck under voice, **Looks** presets, filters, blend modes, motion blur, Ken Burns
  presets, and per-property keyframes with a graph editor. Video and audio clips have a **Playback**
  group directly below the timing fields with a **Reverse** switch; video clips also get an
  **Original audio** switch that mutes or restores the clip's own sound. Image clips can be replaced
  through the media picker, have their background removed, or use **Magic Grab / Select Subject**
  when the required providers are configured. Shape clips have solid or gradient fills, stroke
  color and 0–40 px width controls, and uniform or per-corner radius controls. Width **0** hides
  the outline without losing its color. Text clips have Normal, Bold, Italic, and Bold Italic styles.
  **Animations** presets apply to text, shape, image, and sticker clips and are grouped into
  **Entrance** (such as Pop, Fade Up, Slide In Left, Zoom In), **Emphasis** (Pulse, Shake, Swing), and
  **Exit** (such as Fade Out, Slide Out Left, Spin Out) presets; text clips also get a **Typewriter**
  reveal. You can combine one preset from each category on the same clip. Newly applied Pulse, Shake,
  and Swing emphasis presets can use **Repeat** for a seamless loop; legacy non-seamless Swing animations
  are recognized without offering a misleading Repeat control. Click a selected preset again
  to remove only that category, leaving the others intact. When animations overlap, movement and rotation
  offsets add together, while scale and opacity factors multiply. Manual keyframes keep their existing
  behavior and take precedence over preset contributions to the same property. Audio clips can detect beats.
- **Animation clipboard** — **Copy Animation** captures visual position, size, rotation, opacity, and
  font-size keyframes with their easing, plus motion paths and text reveal. It does not copy content,
  assets or file references, IDs, base geometry, crop/focal state, clip placement or duration, speed,
  transitions, motion blur, or volume. **Paste Animation** replaces the target's compatible visual
  animation rather than merging with it, while preserving the target's content, base properties, and
  existing volume keyframes and fades. Keyframe, path, and reveal timing scales from the source clip's
  duration to the target's. Right-click inside a multi-selection to paste to every compatible selected
  clip as one Undo step. Source volume is reported as skipped. On audio clips, use **Copy keyframes**
  and **Paste keyframes** instead to copy and merge a volume envelope at the same clip-relative times.
- **Captions** — **CC** auto-generates captions from every audio-bearing clip (needs a
  speech-to-text provider such as Deepgram), imports `.srt`/`.vtt` files, and exports the caption
  tracks as `.srt`.
- **AI generation** — the timeline can generate an **AI Video**, **Music**, a **Voiceover**
  (generated, or recorded with your microphone), an **Avatar** video, or a **Slideshow**, and can
  transform, upscale, remove the background of, or regenerate a segment of a selected clip. Each
  generate dialog has a **Provider:** picker: **Default** uses your workspace's media default, or
  pick a configured provider to use its compact studio inline. **AI Video → Include voiceover
  (faceless video)** creates a faceless product video with independent visual and narration tracks;
  the visual provider and the **Voice provider:** (any TTS-capable provider) are selected separately,
  and the narration lands as its own editable audio clip. A generated video is placed paused — press
  **Play** to start playback.
- **Video background removal** — the clip inspector's **Background removal** section and the
  timeline clip menu's **Remove background** submenu offer three choices: **White background**
  (`lucataco/rembg-video`, general object segmentation — products, pets), **Green screen**
  (`arielreplicate/robust_video_matting`, people only), or **Auto (org default)**, which uses the
  model pinned under **Settings → Content → Media Defaults** (falling back to `rembg-video`). The
  clip is replaced with the background-free render when the job finishes; both models run on
  [Replicate](./replicate), and any other model id is rejected server-side.

### AI Video character references

The **Character references** tray holds up to three ordered images. References are saved with the
video design and reused across scene generations. Once the design has content, they persist across
save/reload, and `.pdesign` export/import carries the images and remaps them in the imported design.
A blank design containing only references is not auto-created.

Provider support is specific:

- **MiniMax S2V-01 Subject Reference** uses the first image.
- **Replicate `google/veo-3.1`** sends the ordered images as `reference_images`; 16:9 and 8 seconds
  are required.
- **ElevenLabs Veo 3.1 Fast/Quality** sends the ordered images as subject references
  `reference_image_1..3`; 8 seconds is required and start/end frames cannot be combined with them.

**Default** fallback and first-frame-only providers do not use saved character references, and the
dialog says so. A first frame is source conditioning, not an equivalent character reference;
references do not guarantee consistency.

## Mobile workspace and Brand

On touch screens, clip movement, cross-track placement, trimming, and ruler scrubbing use the same
pointer gestures as a mouse. Selected clips have visible trim handles, and dragging near a timeline
edge scrolls toward more tracks or time. **Zoom to fit** expands the timeline and fits the full
composition; the collapse control leaves compact transport controls and the total duration visible.
With the timeline expanded, the selected clip's exact **Start**, **End**, and **Duration** fields are
available directly below its tracks as well as in the Inspector.

In windows 1025 px wide or narrower, an open design automatically fills the browser window with a
single compact top bar. Tools, Brand, Layers, and the Inspector open as bottom sheets over the canvas
without resizing it. Use **Half** or **Expand**, drag the sheet handle, or collapse the sheet to
restore the full canvas; the first tap on the canvas, or **Escape**, closes an open sheet without
editing anything. The design name remains editable beside the logo. On desktop, **Brand** is available directly from the
tool rail, the right-panel tabs, and **Tools ▸ Workspace**.

The Brand panel works on video designs too: palette colors apply to the selected text, caption, or
shape clip, brand fonts apply to the selected text or caption clip, and a logo is added to the
timeline as an image clip.

Choose a Brand Kit in **Brand Mode** to prioritize its colors, fonts, logos, reference images,
preferred formats, and associated templates, with optional enforcement against that kit. Associated
templates are prioritized before pagination, including libraries larger than one page. **General
Mode — No brand rules** leaves the design unrestricted and disables enforcement without changing any
layers. The organization-selected default brand is labelled **Default**. General Mode's custom
font list includes all kits, with duplicate family/weight/style faces resolved in the same default-first
order in the editor and exported files. The choice is saved in the design and survives versions,
exports, and `.pdesign` reimports. Saving a logo to the Brand Kit and adding it to the canvas are
separate actions; removing a logo from a kit does not delete the File or existing canvas layers.
Manage kits in **Brand Studio** (`/brands`).

## Canvas tools

The tool rail has eight groups: **Move**, **Select**, **Type**, **Shape**, **Pen**, **Paint**,
**Retouch**, and **Hand**. Click a slot to use the tool it shows; click and hold, right-click, or open
it from the keyboard to see the group's flyout, where each tool lists its shortcut letter and a
one-line hint. On mobile, the **Tools** sheet expands the same groups. Single-letter shortcuts are
unchanged (for example **V** Move, **T** Type, **C** Crop, **W** Object or Quick Selection, **G**
Gradient), and **Shift**+letter cycles through that letter's tools. When the workspace has no active AI
provider, AI-only tools such as Object Selection are hidden from the rail and the mobile sheet and
skipped by shortcuts, so **W** selects Quick Selection. Crop and Object Selection sit in the **Select**
flyout; with one unlocked image selected they are also on the floating selection toolbar (desktop),
and the image Inspector's **Crop** section has **Crop on canvas**.

The **Gradient** tool (**G**) shows **Colors and stops** in the options bar so you can set the
gradient before you draw. Drag across an unlocked text, shape, closed path, or fill layer to preview
it on that layer, then choose **Apply** or **Cancel**; Apply is one Undo step. A text layer's color
section also has **Draw on canvas**, which starts the Gradient tool on that layer.

The mouse wheel zooms by default. Laptop users can enable **View → Touchpad mode** to pan with a
two-finger swipe and zoom with a pinch (or **Ctrl/Cmd+scroll**). The preference is remembered per
organization. While editing text, the color control above the text box colors only the selected
characters, so one text box can contain multiple colors. New text uses a font size and starting box
scaled to the active canvas. Existing designs keep their previous fitting behavior, and newly added
text starts with **Auto-fit text** off so its explicit size is preserved.

Enable **Auto-fit text** in the Inspector to shrink flat or mixed-style text only as needed to fit
both the width and height of its box, including a long unbroken word. **Minimum font size** sets the
lower bound (8px by default); text never grows above its authored size, and auto-fit never changes
the box. If content still does not fit at that bound, export Preflight reports the overflow. This is
especially useful for long Bulk Create values. Side handles change only the wrapping frame, while a
corner resize intentionally scales the box, authored size, and minimum together. With auto-fit on,
changing **Size** or using the font-size shortcuts changes the authored ceiling without growing the
box; with it off, the existing intentional box-growth behavior remains.

**Ctrl/Cmd+>** and **Ctrl/Cmd+<** (with or without Shift, including ISO keyboard layouts) increase or
decrease font size across the selection as one undoable edit, starting from the size painted on canvas.
Mixed rich-text sizes adjust independently, and the shortcuts also work in the inline editor without
running in ordinary fields.

Drag an image from your computer, **Insert → Image…** (My Files or stock photos), or **Elements** onto
an unlocked static image or still-image/sticker clip. The compatible target is outlined at its own
bounds with **Drop to replace**; drop directly, or hold **Alt/Option**, to replace it without adding a
duplicate layer. Hold **Shift** instead to insert a new image over that target. Drops on blank canvas
or unsupported targets still insert, and an OS SVG drop imports editable paths. The frame, fit mode, and
focal point are retained; a cross-aspect source gets a cover crop centered on the old crop's relative
center, so the frame never gains empty bands. The new source's intrinsic dimensions are adopted and
linked formats update in one Undo step. Locked targets, video clips, and audio clips are not replacement
targets, and images that cannot be decoded leave the old target unchanged. Existing File Library sources
are never deleted after a failed replacement.

With a text element selected, the Inspector's **Effects** tab shows **Text Effects** tiles — **Arc**,
**Wave**, **Circle**, **Custom** path, **Gradient**, **Outline**, **Drop shadow**, and **3D Extrusion**.
Hover a tile to preview it, click to apply it, and click an active tile to remove just that effect;
**Clear effects** removes them all as one Undo step. Path, shadow, and outline settings are edited on
the same tab, and the result stays editable text.

The **Vertical Type** tool creates text that renders top to bottom, one character per line, on the
canvas and in previews and exports (including video text clips). Double-click it to edit in place;
the stored text stays horizontal. Perspective Crop is listed with the crop tools but is not
available yet.

Beyond layers, shapes, text, and pen/paint tools, the **Tools** menu carries generation —
**Generate Image…**, plus **Generate Video…** and **Generate Audio** in video designs — along with
**Convert Text to Outlines** and **Workspace**. Actions on a selected image are in the Inspector's
**AI Tools** cards (below). **Expand Image (AI)** extends an image beyond its borders (zoom out
1.5×/2×, make square, or extend left, right, up, or down) and requires [Replicate](./replicate).
Expand can also target the **Whole page** with custom
dimensions. Both modes use background-preserving prompts intended to continue the existing scene
without inventing unrequested text or objects. Generation shows a before/after review first, prevents
duplicate submissions, and only changes the selected image or page when you Apply the result.
**Convert Text to Outlines** and **Layer ▸ Symbol ▸ Detach from Symbol** replace the layer in place on
the current format: the new layers take its position in the layer stack and are all selected, and one
Undo restores the original. The
color picker supports alpha; fills include
patterns (with a noise preset) and output backgrounds can carry grain or paper textures. The font
picker includes **Upload font** for one or more of your own `.ttf`, `.otf`, or `.woff2` files.
Batch uploads continue past individual failures and report partial success; WOFF2 fonts are not
used in server-rendered exports.

The image Inspector groups **Remove Background**, **Magic Grab / Select Subject**, **Upscale**,
**Generate Background** (product scenes), **Image to Image**, **Inpaint**, **Expand Image (AI)**, and
**Auto-detect Subject** (sets the focal point) into expandable **AI Tools** cards. Each
card keeps its description, prompt or mask controls, and **Generate** action together. Drafts remain
attached to their selected image, and results cannot overwrite a newer edit.

**Create product scene…** keeps the product intact and editable while generating three reviewed
background variations in Minimalist, Luxury, Promotional, or Lifestyle style, with optional art direction.
It reuses one product extraction and makes three masked-inpaint requests per selected format. The active
format is always included; explicitly select up to four compatible linked static formats (12 backgrounds
total). Each target gets correctly sized source/subject masks and its own variation choice. If only some
formats succeed, their previews remain applicable and the warning names the failed formats. Apply commits
all chosen backgrounds as one Undo step, below foreground content and above the existing full-bleed
backdrop. Regenerating replaces the associated generated background instead of accumulating hidden layers.
Adding a format copies its current scene but never triggers generation; regenerate each new format's scene
when its cutout needs to align.

**Crop** works on both images and visual timeline clips, through canvas handles or the Inspector's
inset sliders. Choose **Free**, **1:1**, **4:5**, **9:16**, or **16:9**, drag with the
rule-of-thirds guide, then choose **Done** or **Cancel**. **Reset** restores the current crop
session's starting rectangle; the Inspector's Reset clears a previously applied crop. Cropping
keeps the selected pixels' aspect ratio. **Cover** fills the frame and crops around the adjustable
focal point, **Fit** letterboxes without cropping, and **Fill** stretches; video and image clips
default to Cover when no fit was saved. Newly inserted images start as centered Cover. The focal point
is also adjustable on an image with an explicit crop (in any fit mode), where moving it repositions
the crop without resizing it, and on an older image with no saved fit, which switches to Cover on the
first adjustment. Each adjustment is one Undo step. Image backgrounds, thumbnails, SVG, and video exports use
the same crop and focal-point geometry as the canvas.

For static images, **Looks** applies a one-click filter preset using the selected image's own
thumbnails. **Adjust** exposes standalone Grayscale and Sepia switches, Brightness, Contrast, and
Saturation as percentages, and Blur in pixels. On a multi-selection, sliders and switches preserve
each image's other filters. Manual edits deselect the exact preset match, and **Reset all** clears every look and
adjustment. Static images and video clips share the same preset definitions and export filters.

### QR codes

Choose **Insert ▸ QR Code…**, enter a URL or plain text, and optionally adjust the code/background
colors, error-correction level, and quiet zone. Postmill inserts a high-resolution PNG on a static
canvas or as a still-image clip on the video timeline. Select it later and use **QR code** in the
Inspector to change its content or style without recreating the layer. The editable settings travel
with saves and `.pdesign` files; previews and exports use the same generated pixels.

### Blend modes

Select one or more layers and choose **Blend mode** in the Inspector's **Common** section. The same
control works on desktop and mobile, supports mixed selections, and includes Multiply, Screen,
Overlay, Soft Light, and additional native and pixel-based modes. Video clips have their own **Blend**
selector with the modes supported by the video renderer. Blend edits are undoable, persist with the
design, and are preserved in static and video exports.

### Cutout Restore and Erase

After **Remove Background**, Apply keeps the original image and turns the reviewed cutout's alpha
into a grayscale mask. In the Inspector's **Cutout refinement** section, or by double-clicking /
double-tapping the masked image, choose **Restore** to paint original pixels back or **Erase** to
remove more of the cutout. Brush size and hardness are adjustable, edits cost no additional AI
credits, and **Show original** / **Show cutout** compares the result. Masks persist through undo,
save/reload, `.pdesign` export/import, static export, and still-image video export. If a refinement
mask cannot be prepared, Apply keeps the flattened cutout instead and Restore remains unavailable.

Older flattened cutouts can gain a refinement mask, but an original background is only restorable
when its pixels are still stored; the Inspector says when they are unavailable. Restore/Erase is
for still images and still-image clips, not per-frame moving-video background removal.

### Stickers from a cutout

When reviewing background removal on a static image, **Turn into sticker** shows a live preview with
**Outline colour**, **Thickness** (0–64 px), **Shadow**, and **Shape** (**Follow cutout**, **Circle**,
or **Rounded**). **Add to design** applies the cutout with that styling as one Undo step; the original
image and its mask stay editable, and the original File is not changed. **Save as sticker** stores a
transparent PNG in the active Brand Kit (you need permission to edit that kit). Saved stickers are
listed under **Stickers** in the Brand panel while that kit is active; click one to add it to the canvas.

### Magic Grab / Select Subject

**Magic Grab / Select Subject** separates the subject into a movable layer and reconstructs the
background through masked inpainting. It appears in the image Inspector's **AI Tools** section, and
in the clip Inspector for still-image clips on the video timeline, only when both a
background-removal and an inpainting provider are available. Only the subject-mask area is
regenerated; unrelated pixels stay unchanged. Review the original, the movable subject, and the
reconstructed background before **Apply Magic Grab**, then use Restore/Erase for any remaining edge
cleanup. On [Replicate](./replicate) the background is reconstructed with Bria Eraser.

### AI Content Assistant and Smart Suggestions

With a text element selected, the Inspector's **AI Content Assistant** can generate alternative
headlines, promotional copy, captions, and calls to action. **Smart suggestions** reviews the current
selection and Brand Kit for font, color, layout, and spacing recommendations. Font and color changes
can be applied directly to static text or video text/caption clips. Suggestions are retained per layer
when you click elsewhere, so deselecting and reselecting a layer does not require generating them again.
Opening a different design clears them; generating suggestions again replaces that layer's previous set.

For static designs, layout suggestions can also align the selection to the canvas or selection bounds,
and spacing suggestions can distribute three or more selected elements evenly. These layout actions
are available for text-only selections because the assistant lives in the text Inspector. Choose
**Apply layout** or **Apply spacing** to make one undoable edit. If the selection, page, or output
changes after the suggestion was generated, its action is disabled until you run Smart suggestions
again. Layout and spacing actions never use AI-authored coordinates.

## Opening the Designer

The Designer accepts a few different entry points, all via the `/media/designer` route:

| Entry point | How it arrives | What loads |
|---|---|---|
| **Single asset** | `?url=&type=&w=&h=` query params (from a studio's Edit in Designer, or a stock browser's Open in Designer). | An image drops onto the static canvas as a thumbnail; audio/video route to the timeline handoff below. |
| **Bulk handoff** | Files → select multiple → **Open all in Designer** stashes the selection in `sessionStorage` and navigates to `?bulk=1`. | All selected assets load onto the static canvas at once. |
| **Timeline handoff** | Any studio's render-queue **Edit in Designer** for audio/video. Same-tab opens stash `{ type, url, fileId, width, height, durationMs }` in `sessionStorage` and open `?timeline=1`; new-tab opens (the render-queue default) stash it in `localStorage` under a one-time id that expires after 5 minutes and open `?timeline=1&handoff=<id>`. If storage is unavailable the payload rides as `mediaType`/`mediaUrl` query params instead. | The asset loads directly onto the video timeline. |
| **Caption handoff** | [Deepgram](./deepgram)'s **Edit in Designer** button (video sources only) stashes `{ url, fileId, width, height, words }` and opens `?captions=1`. | The video loads onto the timeline **and** a caption track is built from the word timings — no re-transcription. |

The caption handoff is the only path (together with the general timeline handoff) that puts a real
video clip on the timeline from a URL — a plain `?url=&type=video` single-asset open only drops a
static thumbnail, not a timeline clip.

## Menu bar and shortcuts

The full action set lives in one registry that drives both the top menu bar (**File**, **Edit**,
**View**, **Insert**, **Layer**, **Select**, **Filter**, **Tools**, **Help**) and the `⌘K` command
palette, so every action is reachable both ways. Each command has one home: **File** groups document
commands (**Canvas Properties…**, **Edit as Video**) with import and export; **Edit** holds **Select
All Layers** / **Deselect Layers** and the **Edit Format Only** and **Brand Enforcement** options;
**Select** is for pixel selections; **Layer ▸ Arrange** holds alignment, distribution, and stacking
order; and **View** holds zoom and display toggles, including **Snap to Guides**. Right-clicking the
canvas also offers **Select All Layers** and **Deselect Layers**. Menus, the command palette, and
**Help ▸ Keyboard Shortcuts** show ⌘, ⌥, and ⇧ on macOS and Ctrl, Alt, and Shift on other systems.
Keyboard shortcuts are scoped to canvas focus. On mobile, the menu bar collapses to four grouped
menus plus a `☰` overflow. On medium-width windows the menu bar moves to its own row in the header so
the header actions stay reachable.

## Exporting

The **Export** dialog offers different formats per mode:

- **Static canvas**: PNG, JPEG, transparent PNG, WebP, PDF, SVG.
- **Video timeline**: MP4, WebM, GIF, animated WebP.

Video exports also take a resolution (720p / 1080p / 4K shorthands or a free scale), frame rate,
**Platform presets** (TikTok, Reels, Shorts, YouTube), optional **Normalize loudness** (-14 LUFS /
-1.5 dBTP, the social-platform target), and a poster/thumbnail. Upload a custom image or choose
**Use current timeline frame** to capture the paused playhead; without a frame choice, the midpoint
is used. After rendering, you can switch between the generated and custom poster, and the choice is
saved to the rendered file in Files. Video renders run asynchronously; progress shows in the dialog.

Static PNG, JPEG, transparent PNG, and WebP files are rendered on the server one output at a time,
so exporting every output stays responsive at high scales. A file saved to Files must be 50 MB or
smaller: an oversized export keeps the format you chose and steps down the scale (and, for JPEG or
WebP, the quality) until it fits, and a warning says what was reduced. If it still cannot fit, the
export fails with "Could not reduce PNG under 50 MB" (or the chosen format) — pick a smaller scale
or JPEG.

GIF and animated WebP are deliberately excluded from the static-canvas format list — a single-frame
Konva snapshot can't produce real animation, so those two only exist as video-mode exports.

**Preflight** checks the outputs and pages selected for export for low solid-background contrast,
text in unsafe areas, missing media sources, text that still overflows its box or the canvas after
fitting, text that overlaps other text, and linked elements missing from a format. Select a
finding to open the relevant output/page and layer or clip. These findings are warnings, not export
blockers; Brand Kit enforcement keeps its separate blocking behavior. Hidden layers are skipped.
Safe-zone checks use measured text lines rather than the full text box when measurement is available.
Rotated geometry, image/gradient/obscured backgrounds, and unavailable text measurements are marked
as unassessed rather than guessed.

Exports can save back into `/files` (with folder selection) or post directly into the composer.
The header's **Export** menu describes both choices: **Save to Files** exports images or videos to
your Files library, and **Create Post** exports the design and starts a new post. The bordered
**Full screen** button beside it fills the browser window (**Esc** exits). After a static-canvas export, the done step also lists each exported file as a download link so you
can save a copy to your computer.

## Bulk Create from a spreadsheet

For a static design, choose **File ▸ Bulk Create…** and upload a CSV or TSV file (maximum 5 MB and
200 data rows). Add `{{variable}}` placeholders to text or image sources, or use template text,
image and color slots. The dialog discovers those variables across all outputs, pages and symbols;
map each one to a spreadsheet column, then preview the first row before starting the batch. If the
design has no variables yet, use **Assign design elements** to map columns directly to text, images,
or colors on any page and choose **Apply variable assignments**. Each stop of a gradient fill can take
its own spreadsheet column. One column can feed multiple elements. Applying is one undoable edit and
keeps the resulting design fully editable.

Use the first spreadsheet row for unique column headers. Text cells are plain text and colors use
`#RRGGBB`. Image cells accept direct HTTP(S) image URLs, same-origin `/uploads/` paths, Google Drive
sharing links, and `=IMAGE("https://example.com/image.png")` formulas. Single-quoted formulas,
semicolon argument separators, and Excel's `_xlfn.IMAGE` prefix are accepted too. The dialog's
**Spreadsheet format** guide can download a CSV template based on the current mappings.

Each successful row creates a separate editable design and saves every output and page as a PNG in
a dedicated batch folder in Files. It also saves a self-contained `.pdesign` archive, so you can
reimport that row and continue editing its text, images, and other elements. Replacement images keep
their aspect ratio: an unspecified fit uses **Cover**, while an explicit Fill, Contain, Cover, or
focal choice is respected. Source-specific crops from the previous image are cleared.

The completed batch links every editable design and Recent Designs. Its ZIP contains all PNGs, the
per-row `.pdesign` files under `editable/`, a `results.json` report, and `source/template.pdesign`
plus `source/data.csv`. Edit that CSV and reimport the template to rerun the same batch with revised
data. The batch folder retains those source files too. Existing template assets stay in place; only
remote images substituted by a row are imported. Every row is validated first; if any row or output
fails, the whole batch rolls back without partial designs, editable files, source files, or a ZIP.
Batches heartbeat while running and stop if the job is cancelled or swept as stale.

---
> Verified against v1.7.0
