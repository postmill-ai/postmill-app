# BeatAPI

Use **Settings → Content → AI Media** to save your organization's BeatAPI API key,
test the connection and enable the provider. The test reads account usage without
starting a render. Generating media uses your BeatAPI balance.

Open **Media → BeatAPI** (`/media/beatapi`) and choose a tab.

| Tab | What to provide | Result |
| --- | --- | --- |
| Text → Image | Describe the scene and select an aspect ratio or Auto. | One Muse Image 2 still |
| Text → Video | Describe the scene and camera motion. | One Muse Video 2 clip |
| Image → Video | Pick one image from Files and describe the motion, for example “Pan across the hills in @Image1.” | One Muse Video 2 clip guided by the image |

Prompts can contain up to 5,000 characters. The image must be reachable by BeatAPI
over HTTPS and no larger than 50 MB. Both video tabs produce 720p clips of 4–30
whole seconds (10 by default). Choose an aspect ratio and turn **Generate audio**
off for a silent clip. Video is billed by duration.

Select **Generate** once. Postmill waits up to five minutes for an image and checks
video progress in the background. If an image times out, check the task in BeatAPI
before retrying to avoid paying twice. Finished assets appear in [Files](../media-library).
Use **Edit in Designer** or **Post** on the [render queue](./index) card to reuse one.
