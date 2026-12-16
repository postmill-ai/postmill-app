/**
 * The organization permission a tool needs for the `user` (web agent) and
 * `comms` (chat-app agent) surfaces. These mirror the REST route that exposes
 * the same operation — the agent must never be a way around RBAC.
 *
 * `access` is separate from `permissions` on purpose:
 *  - `access` drives the legacy MCP/headless mode check (`mcp:read` vs
 *    `mcp:posts:write`; headless is read-only), preserving the public API's
 *    coarse scope model.
 *  - `permissions` is the exact resource/action resolved from the acting
 *    member's role for cookie-authenticated user/comms turns.
 */
export type PermissionAction = 'create' | 'read' | 'update' | 'delete' | 'manage';

export type ToolPermission = {
  resource: string;
  action: Exclude<PermissionAction, 'manage'>;
};

/** Any one of the nested requirements satisfies the tool. */
export type ToolPermissionRequirement =
  | ToolPermission
  | { anyOf: ToolPermission[] };

type Resolvable<T> = T | ((input: any) => T);

export type ToolPolicy = {
  /** Legacy MCP/headless access class. */
  access: Resolvable<'read' | 'write'>;
  /** Exact RBAC requirement(s); all top-level entries are required. */
  permissions: Resolvable<ToolPermissionRequirement[]>;
};

const read = (resource: string): ToolPolicy => ({
  access: 'read',
  permissions: [{ resource, action: 'read' }],
});

const write = (
  resource: string,
  action: Exclude<PermissionAction, 'manage'> = 'create',
): ToolPolicy => ({
  access: 'write',
  permissions: [{ resource, action }],
});

/**
 * Every tool registered in `tool.list.ts` must have an entry here. A missing
 * entry fails closed at runtime, and `__tests__/guard-coverage.spec.ts` keeps this map
 * in sync with the registry.
 */
export const TOOL_PERMISSIONS: Record<string, ToolPolicy> = {
  // Channels are read through the composer's ungated GET /integrations route,
  // so a member who may create posts keeps that access. A channel reader also
  // passes; unrelated roles do not.
  integrationList: {
    access: 'read',
    permissions: [
      {
        anyOf: [
          { resource: 'channels', action: 'read' },
          { resource: 'posts', action: 'create' },
        ],
      },
    ],
  },
  integrationSchema: {
    access: 'read',
    permissions: [
      {
        anyOf: [
          { resource: 'channels', action: 'read' },
          { resource: 'posts', action: 'create' },
        ],
      },
    ],
  },
  // Matches POST /integrations/function (channels:update), even though the
  // tool itself is annotated read-only.
  triggerTool: {
    access: 'read',
    permissions: [{ resource: 'channels', action: 'update' }],
  },
  integrationSchedulePostTool: write('posts', 'create'),

  generateVideoTool: write('media', 'create'),
  generateImageTool: write('media', 'create'),
  uploadFromUrlTool: write('media', 'create'),
  designerDesign: {
    access: 'write',
    permissions: (input) =>
      input?.designId
        ? [{ resource: 'media', action: 'update' }]
        : [{ resource: 'media', action: 'create' }],
  },

  analyticsOverview: read('analytics'),
  bestTime: read('analytics'),
  recommendations: read('analytics'),
  analyticsPost: read('analytics'),
  watchlist: read('analytics'),

  listMediaProviders: read('media'),
  listMediaModels: read('media'),
  mediaStudioGenerate: write('media', 'create'),
  mediaJobStatus: read('media'),

  campaignCreate: write('posts', 'create'),
  campaignUpdate: write('posts', 'update'),
  campaignDashboard: read('posts'),
  campaignTag: write('posts', 'update'),

  commentsInbox: read('comments'),
  commentReply: write('comments', 'create'),

  // Transient content generation is still a post-authoring action: it would be
  // useless (and a budget drain) for a role that cannot create posts.
  generatePostContent: {
    access: 'read',
    permissions: [{ resource: 'posts', action: 'create' }],
  },
  runGenerator: {
    access: (input) => (input?.isPicture ? 'write' : 'read'),
    permissions: (input) =>
      input?.isPicture
        ? [
            { resource: 'posts', action: 'create' },
            { resource: 'media', action: 'create' },
          ]
        : [{ resource: 'posts', action: 'create' }],
  },
  runContentPipeline: {
    access: 'read',
    permissions: [{ resource: 'posts', action: 'create' }],
  },

  ragSearch: read('brands'),
  brandMemorySearch: read('brands'),
  brandProfile: read('brands'),
  brandMemoryReindex: write('brands', 'update'),

  listPosts: read('posts'),
  getPost: read('posts'),
  reschedulePost: write('posts', 'update'),
  deletePost: write('posts', 'delete'),
  approveDraft: write('posts', 'update'),

  filesSearch: read('media'),
  stockSearch: read('media'),
};

export function resolveToolPolicy(
  toolName: string,
  input: unknown,
): { access: 'read' | 'write'; permissions: ToolPermissionRequirement[] } | null {
  const policy = TOOL_PERMISSIONS[toolName];
  if (!policy) return null;
  return {
    access:
      typeof policy.access === 'function' ? policy.access(input) : policy.access,
    permissions:
      typeof policy.permissions === 'function'
        ? policy.permissions(input)
        : policy.permissions,
  };
}
