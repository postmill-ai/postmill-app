import type { StudioDescriptor, StudioField } from '../studio-kit/types';

const ratios = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const ratioOptions = (extra: string) =>
  [extra, ...ratios].map((value) => ({ value, label: value === 'auto' ? 'Auto' : value }));

const videoFields: StudioField[] = [
  {
    type: 'number',
    name: 'duration',
    label: 'Duration (seconds)',
    min: 4,
    max: 30,
    step: 1,
    default: 10,
    required: true,
    help: 'BeatAPI bills video by the second.',
  },
  {
    type: 'select',
    name: 'aspect_ratio',
    label: 'Aspect ratio',
    default: '16:9',
    options: ratioOptions('21:9'),
  },
  { type: 'toggle', name: 'generate_audio', label: 'Generate audio', default: true },
];

export const beatapiDescriptor: StudioDescriptor = {
  provider: 'beatapi',
  title: 'BeatAPI',
  landing: {
    website: 'https://beatapi.io',
    tagline: 'Create a still or a short video from a prompt.',
    description:
      'Use Muse Image 2 for stills and Muse Video 2 for 720p clips. Choose an image from your library to guide the video.',
    badges: ['Image', 'Video'],
    highlights: [
      'Choose a portrait, landscape or square format',
      'Set a clip length from 4 to 30 seconds',
      'Generate synchronized sound or a silent clip',
      'Save the result to Files for your next post',
    ],
  },
  tabs: [
    {
      key: 'text-to-image',
      label: 'Text → Image',
      operation: 'image',
      model: 'muse-image-2',
      description: 'Generate one still with Muse Image 2.',
      fields: [
        {
          type: 'prompt',
          name: 'prompt',
          label: 'Prompt',
          required: true,
          placeholder: 'Describe the image…',
        },
        {
          type: 'select',
          name: 'aspect_ratio',
          label: 'Aspect ratio',
          default: 'auto',
          options: ratioOptions('auto'),
        },
      ],
    },
    {
      key: 'text-to-video',
      label: 'Text → Video',
      operation: 'video',
      model: 'muse-video-2',
      description: 'Create a 720p clip with Muse Video 2.',
      fields: [
        {
          type: 'prompt',
          name: 'prompt',
          label: 'Prompt',
          required: true,
          placeholder: 'Describe the scene and camera movement…',
        },
        ...videoFields,
      ],
    },
    {
      key: 'image-to-video',
      label: 'Image → Video',
      operation: 'video',
      model: 'muse-video-2',
      description: 'Guide Muse Video 2 with one reference image. Mention it as @Image1 in your prompt.',
      fields: [
        {
          type: 'media',
          name: 'reference_image',
          label: 'Reference image',
          accept: 'image',
          required: true,
          help: 'Up to 50 MB. BeatAPI must be able to download the image over HTTPS.',
        },
        {
          type: 'prompt',
          name: 'prompt',
          label: 'Prompt',
          required: true,
          placeholder: 'A breeze moves the leaves in @Image1…',
        },
        ...videoFields,
      ],
    },
  ],
};
