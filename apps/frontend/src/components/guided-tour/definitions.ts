import { GuidedTourDefinition } from './types';

export const CREATE_POST_TOUR: GuidedTourDefinition = {
  id: 'create-post',
  path: '/posts/post',
  version: 1,
  steps: [
    {
      id: 'channels',
      target: 'create-post-channels',
      titleKey: 'guided_tour_create_post_channels_title',
      title: 'Pick where to post',
      descriptionKey: 'guided_tour_create_post_channels_description',
      description:
        'Try it: select the channels you want. Each one gets the right editor and preview automatically.',
    },
    {
      id: 'editor',
      target: 'create-post-editor',
      titleKey: 'guided_tour_create_post_editor_title',
      title: 'Write your post',
      descriptionKey: 'guided_tour_create_post_editor_description',
      description:
        'Add your text and media here. You can tailor the content for each selected channel.',
    },
    {
      id: 'schedule',
      target: 'create-post-schedule',
      titleKey: 'guided_tour_create_post_schedule_title',
      title: 'Choose when it goes out',
      descriptionKey: 'guided_tour_create_post_schedule_description',
      description:
        'Pick a date, save a draft, or add the post to your calendar when it is ready.',
    },
    {
      id: 'preview',
      target: 'create-post-preview',
      titleKey: 'guided_tour_create_post_preview_title',
      title: 'Check every preview',
      descriptionKey: 'guided_tour_create_post_preview_description',
      description:
        'Review how the post will look on each channel before you schedule it.',
    },
  ],
};

export const DASHBOARD_TOUR: GuidedTourDefinition = {
  id: 'dashboard',
  path: '/dashboard',
  version: 1,
  steps: [
    {
      id: 'actions',
      target: 'dashboard-actions',
      titleKey: 'guided_tour_dashboard_actions_title',
      title: 'Start something new',
      descriptionKey: 'guided_tour_dashboard_actions_description',
      description: 'Create a post, a campaign, or a design right from Home.',
    },
    {
      id: 'attention',
      target: 'dashboard-attention',
      titleKey: 'guided_tour_dashboard_attention_title',
      title: 'See what needs you',
      descriptionKey: 'guided_tour_dashboard_attention_description',
      description:
        'Failed posts, pending approvals, channels to reconnect, and unread replies collect here so nothing slips.',
    },
    {
      id: 'schedule',
      target: 'dashboard-schedule',
      titleKey: 'guided_tour_dashboard_schedule_title',
      title: 'Your next 7 days',
      descriptionKey: 'guided_tour_dashboard_schedule_description',
      description:
        'See what goes out this week. Use Fill on an empty day to plan a post for it.',
    },
    {
      id: 'performance',
      target: 'dashboard-performance',
      titleKey: 'guided_tour_dashboard_performance_title',
      title: 'Your week in numbers',
      descriptionKey: 'guided_tour_dashboard_performance_description',
      description:
        'Engagement, published and scheduled posts, and unread replies at a glance. View all opens Analytics.',
    },
    {
      id: 'customize',
      target: 'dashboard-customize',
      titleKey: 'guided_tour_dashboard_customize_title',
      title: 'Make Home yours',
      descriptionKey: 'guided_tour_dashboard_customize_description',
      description: 'Choose which sections Home shows.',
    },
  ],
};

export const POSTS_TOUR: GuidedTourDefinition = {
  id: 'posts-calendar',
  path: '/posts',
  version: 1,
  steps: [
    {
      id: 'views',
      target: 'posts-views',
      titleKey: 'guided_tour_posts_views_title',
      title: 'Choose your view',
      descriptionKey: 'guided_tour_posts_views_description',
      description:
        'Switch between the calendar and list, then move through days, weeks, or months.',
    },
    {
      id: 'filters',
      target: 'posts-filters',
      titleKey: 'guided_tour_posts_filters_title',
      title: 'Find the posts you need',
      descriptionKey: 'guided_tour_posts_filters_description',
      description:
        'Filter by channel, status, campaign, and more without changing your calendar.',
    },
    {
      id: 'calendar',
      target: 'posts-calendar',
      titleKey: 'guided_tour_posts_calendar_title',
      title: 'Your schedule at a glance',
      descriptionKey: 'guided_tour_posts_calendar_description',
      description:
        'Open a post for its details, or drag it to another day to reschedule it.',
    },
  ],
};

export const DESIGNER_START_TOUR: GuidedTourDefinition = {
  id: 'designer-start',
  path: '/media/designer',
  version: 1,
  steps: [
    {
      id: 'new',
      target: 'designer-start-new',
      titleKey: 'guided_tour_designer_new_title',
      title: 'Start with a format',
      descriptionKey: 'guided_tour_designer_new_description',
      description:
        'Create an image or video design. You can also turn a spreadsheet into multiple designs.',
    },
    {
      id: 'recent',
      target: 'designer-start-recent',
      titleKey: 'guided_tour_designer_recent_title',
      title: 'Continue your work',
      descriptionKey: 'guided_tour_designer_recent_description',
      description:
        'Open a recent design to pick up where you left off.',
    },
    {
      id: 'templates',
      target: 'designer-start-templates',
      titleKey: 'guided_tour_designer_templates_title',
      title: 'Or begin with a template',
      descriptionKey: 'guided_tour_designer_templates_description',
      description:
        'Browse templates when you want a ready-made starting point.',
    },
    {
      id: 'import',
      target: 'designer-start-import',
      titleKey: 'guided_tour_designer_import_title',
      title: 'Bring a design with you',
      descriptionKey: 'guided_tour_designer_import_description',
      description:
        'Import a .pdesign or .json file to open an existing editable design.',
    },
  ],
};

export const GUIDED_TOUR_DEFINITIONS = [
  DASHBOARD_TOUR,
  CREATE_POST_TOUR,
  POSTS_TOUR,
  DESIGNER_START_TOUR,
];
