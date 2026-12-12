import type { AgentToolInterface } from '@postmill-ai/nestjs-libraries/chat/agent.tool.interface';

const RESOURCES = [
  'posts', 'media', 'channels', 'analytics', 'comments', 'webhooks',
  'autopost', 'settings', 'organization', 'members', 'brands',
  'ai-config', 'media-config', 'storage-config', 'shortlink-config', 'billing',
  'notifications', 'oauth_apps',
];
const ACTIONS = ['create', 'read', 'update', 'delete', 'manage'];

/** Full-role default for user/comms tool tests; pass `permissions` to narrow. */
export const FULL_PERMISSIONS = RESOURCES.flatMap((resource) =>
  ACTIONS.map((action) => `${resource}:${action}`),
);

function withDefaultPermissions(access: Record<string, any> | string | undefined) {
  if (access === undefined) return access;
  const parsed = typeof access === 'string' ? JSON.parse(access) : access;
  if (parsed?.mode === 'user' || parsed?.mode === 'comms') {
    return { role: 'test-full', permissions: FULL_PERMISSIONS, ...parsed };
  }
  return access;
}

export type ToolContextInput = {
  inputData: Record<string, any>;
  organization?: Record<string, any> | string;
  user?: Record<string, any> | string;
  access?: Record<string, any> | string;
  ui?: boolean | string;
};

class RequestContext {
  private readonly store = new Map<string, string>();

  constructor(seed: {
    organization?: Record<string, any> | string;
    user?: Record<string, any> | string;
    access?: Record<string, any> | string;
    ui?: boolean | string;
  }) {
    if (seed.organization !== undefined) {
      this.store.set(
        'organization',
        typeof seed.organization === 'string'
          ? seed.organization
          : JSON.stringify(seed.organization)
      );
    }
    if (seed.user !== undefined) {
      this.store.set(
        'user',
        typeof seed.user === 'string' ? seed.user : JSON.stringify(seed.user)
      );
    }
    if (seed.access !== undefined) {
      this.store.set(
        'access',
        typeof seed.access === 'string' ? seed.access : JSON.stringify(seed.access)
      );
    }
    if (seed.ui !== undefined) {
      this.store.set(
        'ui',
        typeof seed.ui === 'string' ? seed.ui : String(seed.ui)
      );
    } else {
      this.store.set('ui', 'false');
    }
  }

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  set(key: string, value: string): void {
    this.store.set(key, value);
  }
}

export async function executeTool(
  toolInstance: AgentToolInterface,
  { inputData, organization, user, access, ui }: ToolContextInput
): Promise<any> {
  const tool = await toolInstance.run();
  const requestContext = new RequestContext({
    organization,
    user,
    access: withDefaultPermissions(access),
    ui,
  });
  return tool.execute(inputData, { requestContext });
}

export function makeOrganization(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'org-test-1',
    name: 'Test Organization',
    ...overrides,
  };
}

export function makeUser(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'user-test-1',
    email: 'test@example.com',
    ...overrides,
  };
}
