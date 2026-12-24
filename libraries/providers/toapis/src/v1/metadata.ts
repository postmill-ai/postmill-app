import { ProviderMetadata } from '@postmill-ai/provider-kernel';

export const metadata: ProviderMetadata = {
  "id": "toapis",
  "displayName": "ToAPIs",
  "kind": "hub",
  "domains": [
    "media"
  ],
  "mediaCategories": [
    "image-slide",
    "image-to-image",
    "image-to-video",
    "text-to-image",
    "text-to-video"
  ],
  "hasModelList": true,
  "modelHints": {
    "text-to-image": [
      "gpt-image-2",
      "gpt-image"
    ],
    "image-to-image": [
      "gpt-image-2",
      "gpt-image"
    ],
    "text-to-video": [
      "seedance-2",
      "seedance"
    ],
    "image-to-video": [
      "seedance-2",
      "seedance"
    ]
  },
  "docsUrl": "https://docs.toapis.com",
  "website": "https://toapis.com",
  "description": {
    "en": "ToAPIs aggregates public image and video models behind a single async API. Bring your own ToAPIs key to generate stills and clips from models such as GPT Image, FLUX, Seedance, Kling, and Veo."
  },
  "mediaModels": {
    "image-to-image": [
      {
        "id": "gpt-image-2",
        "label": "GPT Image 2",
        "fields": [
          {
            "name": "size",
            "type": "select",
            "label": "Aspect ratio",
            "default": "1:1",
            "options": [
              {
                "value": "1:1",
                "label": "Square 1:1"
              },
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              }
            ]
          }
        ]
      },
      {
        "id": "flux-kontext-pro",
        "label": "FLUX Kontext Pro",
        "fields": [
          {
            "name": "size",
            "type": "select",
            "label": "Aspect ratio",
            "default": "1:1",
            "options": [
              {
                "value": "1:1",
                "label": "Square 1:1"
              },
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              }
            ]
          }
        ]
      }
    ],
    "image-to-video": [
      {
        "id": "seedance-2",
        "label": "Seedance 2",
        "fields": [
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (s)",
            "default": 5,
            "min": 4,
            "max": 15,
            "step": 1
          }
        ]
      },
      {
        "id": "kling-v3",
        "label": "Kling v3",
        "fields": [
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (s)",
            "default": 5,
            "min": 4,
            "max": 15,
            "step": 1
          }
        ]
      }
    ],
    "text-to-image": [
      {
        "id": "gpt-image-2",
        "label": "GPT Image 2",
        "fields": [
          {
            "name": "size",
            "type": "select",
            "label": "Aspect ratio",
            "default": "1:1",
            "options": [
              {
                "value": "1:1",
                "label": "Square 1:1"
              },
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "4:3",
                "label": "Landscape 4:3"
              },
              {
                "value": "3:4",
                "label": "Portrait 3:4"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "1k",
            "options": [
              {
                "value": "1k",
                "label": "1K"
              },
              {
                "value": "2k",
                "label": "2K"
              },
              {
                "value": "4k",
                "label": "4K"
              }
            ]
          }
        ]
      },
      {
        "id": "flux-2-pro",
        "label": "FLUX.2 Pro",
        "fields": [
          {
            "name": "size",
            "type": "select",
            "label": "Aspect ratio",
            "default": "1:1",
            "options": [
              {
                "value": "1:1",
                "label": "Square 1:1"
              },
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "4:3",
                "label": "Landscape 4:3"
              },
              {
                "value": "3:4",
                "label": "Portrait 3:4"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "1k",
            "options": [
              {
                "value": "1k",
                "label": "1K"
              },
              {
                "value": "2k",
                "label": "2K"
              },
              {
                "value": "4k",
                "label": "4K"
              }
            ]
          }
        ]
      },
      {
        "id": "gemini-3-pro-image-preview",
        "label": "Gemini 3 Pro Image",
        "fields": [
          {
            "name": "size",
            "type": "select",
            "label": "Aspect ratio",
            "default": "1:1",
            "options": [
              {
                "value": "1:1",
                "label": "Square 1:1"
              },
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "4:3",
                "label": "Landscape 4:3"
              },
              {
                "value": "3:4",
                "label": "Portrait 3:4"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "1k",
            "options": [
              {
                "value": "1k",
                "label": "1K"
              },
              {
                "value": "2k",
                "label": "2K"
              },
              {
                "value": "4k",
                "label": "4K"
              }
            ]
          }
        ]
      }
    ],
    "text-to-video": [
      {
        "id": "seedance-2",
        "label": "Seedance 2",
        "fields": [
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "16:9",
            "options": [
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "1:1",
                "label": "Square 1:1"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "720p",
            "options": [
              {
                "value": "480p",
                "label": "480p"
              },
              {
                "value": "720p",
                "label": "720p"
              },
              {
                "value": "1080p",
                "label": "1080p"
              }
            ]
          },
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (s)",
            "default": 5,
            "min": 4,
            "max": 15,
            "step": 1
          }
        ]
      },
      {
        "id": "kling-v3",
        "label": "Kling v3",
        "fields": [
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "16:9",
            "options": [
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "1:1",
                "label": "Square 1:1"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "720p",
            "options": [
              {
                "value": "480p",
                "label": "480p"
              },
              {
                "value": "720p",
                "label": "720p"
              },
              {
                "value": "1080p",
                "label": "1080p"
              }
            ]
          },
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (s)",
            "default": 5,
            "min": 4,
            "max": 15,
            "step": 1
          }
        ]
      },
      {
        "id": "veo3.1-fast",
        "label": "Veo 3.1 Fast",
        "fields": [
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "16:9",
            "options": [
              {
                "value": "16:9",
                "label": "Landscape 16:9"
              },
              {
                "value": "9:16",
                "label": "Portrait 9:16"
              },
              {
                "value": "1:1",
                "label": "Square 1:1"
              }
            ]
          },
          {
            "name": "resolution",
            "type": "select",
            "label": "Resolution",
            "default": "720p",
            "options": [
              {
                "value": "480p",
                "label": "480p"
              },
              {
                "value": "720p",
                "label": "720p"
              },
              {
                "value": "1080p",
                "label": "1080p"
              }
            ]
          },
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (s)",
            "default": 5,
            "min": 4,
            "max": 15,
            "step": 1
          }
        ]
      }
    ]
  }
};
