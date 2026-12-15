# Azure OpenAI

**Azure OpenAI** (`/media/azure`) brings Microsoft Azure's managed OpenAI service into Postmill, letting you generate images with DALL·E and gpt-image deployments through Azure's enterprise AI infrastructure.

## Where to configure

Configure your Azure AI provider once under **Settings → AI**. Azure is a universal-credential provider: the same key drives both the LLM and media studio, so you do not need a separate **Settings → Content → AI Media** entry. The Settings → AI form asks for your **API Key**, **Azure Resource Name**, an optional **API Version**, and the optional **Chat Deployment Name**, **Image Deployment Name**, and **Embedding Deployment Name** fields. **Test connection** on the media side is a free probe — it lists your resource's deployments (`GET https://<resource>.openai.azure.com/openai/models`) and never bills a generation. See [Settings](../settings) for provider setup.

## Tabs / operations

| Tab | Operation | Key fields | Produces |
|---|---|---|---|
| **Text → Image** | Image | Deployment (DALL·E 3 / gpt-image-1), prompt, size, number of images | PNG/WebP image(s) in `/files` |

## Generation flow

The studio posts the job through the shared Studio Kit pipeline. Completed images land in the [Media Library](../media-library) and appear in the Render Queue, where you can **Edit in Designer** or **Post** them. See [Media Studios overview](./index) for the common hand-off flow.

## Caveats

- **Image only.** Azure's AI-SDK bridge currently handles image generation; video and audio are not exposed.
- **Deployment names are tenant-defined.** When **Image Deployment Name** is set, every image job uses that deployment whatever the Deployment dropdown shows. **Chat Deployment Name** likewise replaces every chat model choice, so pick the catalog model that matches the deployment's underlying model — spend is tracked by the catalog id. **Embedding Deployment Name** does the same for embeddings. Leave a field empty to use the catalog model id as the deployment name.
- Output is returned synchronously through the AI-SDK bridge, so image jobs complete inline rather than through a background poll.

## Related docs

- [Media Studios overview](./index) — shared render-queue and hand-off flow.
- [Media Library](../media-library) — where finished images are saved.
- [Settings](../settings) — configuring AI providers.

---
> Verified against v1.7.0
