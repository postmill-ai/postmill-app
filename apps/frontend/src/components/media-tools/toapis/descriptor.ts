import type { StudioDescriptor } from '@postmill-ai/frontend/components/media-tools/studio-kit/types';

// ToAPIs hub — image and video models from many vendors behind one API key.
// Field names are ToAPIs native params. Image generation is async and completed
// inside the adapter; video returns a task id and is polled by the studio queue.
// Model dropdowns load live from GET /v1/models?type=image|video, with the
// curated options below as a static fallback.
export const toapisDescriptor: StudioDescriptor = {
  landing: {
    website: 'https://toapis.com',
    tagline: 'One API key for many image and video models',
    description:
      'ToAPIs aggregates public image and video models behind a single async API. Bring your own ToAPIs key to generate stills and clips from models such as GPT Image, FLUX, Seedance, Kling, and Veo.',
    badges: ['Image', 'Video'],
    highlights: [
      'Image and video generation through one ToAPIs API key',
      'Live model catalog filtered to image or video',
      'Async tasks with status polling until the artifact is ready',
      'Text-to-image, image-to-image, text-to-video, and image-to-video',
      'OpenAI-style Bearer authentication',
    ],
  },
  provider: 'toapis',
  title: 'ToAPIs',
  tabs: [
    {
      key: 'text-to-image',
      label: 'Text → Image',
      operation: 'image',
      description: 'Generate a still image from a text prompt.',
      fields: [
        {
          type: 'select',
          name: 'model',
          label: 'Model',
          source: 'models',
          default: 'gpt-image-2',
          options: [
            { value: 'gpt-image-2', label: 'GPT Image 2' },
            { value: 'flux-2-pro', label: 'FLUX.2 Pro' },
            { value: 'gemini-3-pro-image-preview', label: 'Gemini 3 Pro Image' },
          ],
        },
        { type: 'prompt', name: 'prompt', label: 'Prompt', required: true, placeholder: 'Describe the image…' },
        {
          type: 'select',
          name: 'size',
          label: 'Aspect ratio',
          default: '1:1',
          options: [
            { value: '1:1', label: 'Square 1:1' },
            { value: '16:9', label: 'Landscape 16:9' },
            { value: '9:16', label: 'Portrait 9:16' },
            { value: '4:3', label: 'Landscape 4:3' },
            { value: '3:4', label: 'Portrait 3:4' },
          ],
        },
        {
          type: 'select',
          name: 'resolution',
          label: 'Resolution',
          default: '1k',
          options: [
            { value: '1k', label: '1K' },
            { value: '2k', label: '2K' },
            { value: '4k', label: '4K' },
          ],
        },
      ],
    },
    {
      key: 'image-to-image',
      label: 'Image → Image',
      operation: 'image',
      description: 'Edit or restyle a source image with a text prompt.',
      fields: [
        {
          type: 'select',
          name: 'model',
          label: 'Model',
          source: 'models',
          default: 'gpt-image-2',
          options: [
            { value: 'gpt-image-2', label: 'GPT Image 2' },
            { value: 'flux-kontext-pro', label: 'FLUX Kontext Pro' },
          ],
        },
        { type: 'media', name: 'reference_image', label: 'Source image', accept: 'image', required: true },
        { type: 'prompt', name: 'prompt', label: 'Prompt', required: true, placeholder: 'Describe the edit…' },
        {
          type: 'select',
          name: 'size',
          label: 'Aspect ratio',
          default: '1:1',
          options: [
            { value: '1:1', label: 'Square 1:1' },
            { value: '16:9', label: 'Landscape 16:9' },
            { value: '9:16', label: 'Portrait 9:16' },
          ],
        },
      ],
    },
    {
      key: 'text-to-video',
      label: 'Text → Video',
      operation: 'video',
      description: 'Generate a video clip from a text prompt.',
      fields: [
        {
          type: 'select',
          name: 'model',
          label: 'Model',
          source: 'models',
          default: 'seedance-2',
          options: [
            { value: 'seedance-2', label: 'Seedance 2' },
            { value: 'kling-v3', label: 'Kling v3' },
            { value: 'veo3.1-fast', label: 'Veo 3.1 Fast' },
          ],
        },
        { type: 'prompt', name: 'prompt', label: 'Prompt', required: true, placeholder: 'Describe the scene…' },
        {
          type: 'select',
          name: 'aspect_ratio',
          label: 'Aspect ratio',
          default: '16:9',
          options: [
            { value: '16:9', label: 'Landscape 16:9' },
            { value: '9:16', label: 'Portrait 9:16' },
            { value: '1:1', label: 'Square 1:1' },
          ],
        },
        {
          type: 'select',
          name: 'resolution',
          label: 'Resolution',
          default: '720p',
          options: [
            { value: '480p', label: '480p' },
            { value: '720p', label: '720p' },
            { value: '1080p', label: '1080p' },
          ],
        },
        { type: 'number', name: 'duration', label: 'Duration (s)', min: 4, max: 15, step: 1, default: 5 },
      ],
    },
    {
      key: 'image-to-video',
      label: 'Image → Video',
      operation: 'video',
      description: 'Animate a source image into a video clip.',
      fields: [
        {
          type: 'select',
          name: 'model',
          label: 'Model',
          source: 'models',
          default: 'seedance-2',
          options: [
            { value: 'seedance-2', label: 'Seedance 2' },
            { value: 'kling-v3', label: 'Kling v3' },
          ],
        },
        { type: 'media', name: 'image_url', label: 'Source image', accept: 'image', required: true },
        { type: 'prompt', name: 'prompt', label: 'Prompt', placeholder: 'Describe the motion…' },
        { type: 'number', name: 'duration', label: 'Duration (s)', min: 4, max: 15, step: 1, default: 5 },
      ],
    },
  ],
};
