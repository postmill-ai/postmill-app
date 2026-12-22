import { ProviderMetadata } from '@postmill-ai/provider-kernel';

export const metadata: ProviderMetadata = {
  "id": "beatapi",
  "displayName": "BeatAPI",
  "kind": "direct",
  "domains": [
    "media"
  ],
  "mediaCategories": [
    "image-to-video",
    "text-to-image",
    "text-to-video"
  ],
  "hasModelList": false,
  "docsUrl": "https://docs.beatapi.io",
  "website": "https://beatapi.io",
  "description": {
    "en": "Use Muse Image 2 for stills and Muse Video 2 for 720p clips. Choose an image from your library to guide the video."
  },
  "mediaModels": {
    "text-to-image": [
      {
        "id": "muse-image-2",
        "label": "BeatAPI (Text → Image)",
        "fields": [
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "auto",
            "options": [
              {
                "value": "auto",
                "label": "Auto"
              },
              {
                "value": "16:9",
                "label": "16:9"
              },
              {
                "value": "9:16",
                "label": "9:16"
              },
              {
                "value": "1:1",
                "label": "1:1"
              },
              {
                "value": "4:3",
                "label": "4:3"
              },
              {
                "value": "3:4",
                "label": "3:4"
              }
            ]
          }
        ]
      }
    ],
    "text-to-video": [
      {
        "id": "muse-video-2",
        "label": "BeatAPI (Text → Video)",
        "fields": [
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (seconds)",
            "default": 10,
            "min": 4,
            "max": 30,
            "step": 1,
            "required": true,
            "help": "BeatAPI bills video by the second."
          },
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "16:9",
            "options": [
              {
                "value": "21:9",
                "label": "21:9"
              },
              {
                "value": "16:9",
                "label": "16:9"
              },
              {
                "value": "9:16",
                "label": "9:16"
              },
              {
                "value": "1:1",
                "label": "1:1"
              },
              {
                "value": "4:3",
                "label": "4:3"
              },
              {
                "value": "3:4",
                "label": "3:4"
              }
            ]
          },
          {
            "name": "generate_audio",
            "type": "toggle",
            "label": "Generate audio",
            "default": true
          }
        ]
      }
    ],
    "image-to-video": [
      {
        "id": "muse-video-2",
        "label": "BeatAPI (Image → Video)",
        "fields": [
          {
            "name": "duration",
            "type": "number",
            "label": "Duration (seconds)",
            "default": 10,
            "min": 4,
            "max": 30,
            "step": 1,
            "required": true,
            "help": "BeatAPI bills video by the second."
          },
          {
            "name": "aspect_ratio",
            "type": "select",
            "label": "Aspect ratio",
            "default": "16:9",
            "options": [
              {
                "value": "21:9",
                "label": "21:9"
              },
              {
                "value": "16:9",
                "label": "16:9"
              },
              {
                "value": "9:16",
                "label": "9:16"
              },
              {
                "value": "1:1",
                "label": "1:1"
              },
              {
                "value": "4:3",
                "label": "4:3"
              },
              {
                "value": "3:4",
                "label": "3:4"
              }
            ]
          },
          {
            "name": "generate_audio",
            "type": "toggle",
            "label": "Generate audio",
            "default": true
          }
        ]
      }
    ]
  }
};
