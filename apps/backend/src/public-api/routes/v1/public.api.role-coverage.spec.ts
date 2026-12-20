import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { RbacSeeder } from '@postmill-ai/nestjs-libraries/database/seeds/rbac-seeder';
import { PublicAnalyticsV1Controller } from './public.analytics.v1.controller';
import { PublicIntegrationsController } from './public.integrations.controller';

// KAN-2761: public API credentials now enforce the granting member's current
// role on every permission-gated public handler. Verify that the seeded roles
// used by normal org members actually hold every permission the public routes
// require for the actions those roles can perform through the dashboard UI.

interface Permission {
  resource: string;
  action: string;
}

interface PublicHandler {
  controller: string;
  method: string;
  httpMethod: RequestMethod;
  path: unknown;
  permission: Permission | undefined;
}

type RoleKey = 'member' | 'editor' | 'admin';

const PUBLIC_CONTROLLERS = [
  { name: 'PublicIntegrationsController', ctor: PublicIntegrationsController },
  { name: 'PublicAnalyticsV1Controller', ctor: PublicAnalyticsV1Controller },
] as const;

function discoverPublicRoutes(): PublicHandler[] {
  const handlers: PublicHandler[] = [];
  for (const { name, ctor } of PUBLIC_CONTROLLERS) {
    const proto = ctor.prototype;
    const classPermission = Reflect.getMetadata(
      REQUIRE_PERMISSION_KEY,
      ctor,
    ) as Permission | undefined;

    for (const method of Object.getOwnPropertyNames(proto)) {
      if (method === 'constructor') continue;
      const handler = proto[method];
      if (typeof handler !== 'function') continue;

      const httpMethod = Reflect.getMetadata(
        METHOD_METADATA,
        handler,
      ) as RequestMethod | undefined;
      if (httpMethod === undefined) continue;

      const methodPermission = Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        handler,
      ) as Permission | undefined;

      handlers.push({
        controller: name,
        method,
        httpMethod,
        path: Reflect.getMetadata(PATH_METADATA, handler),
        // Mirrors OrgRbacGuard's getAllAndOverride([handler, class]).
        permission: methodPermission ?? classPermission,
      });
    }
  }
  return handlers;
}

async function collectSeededGrants(): Promise<Record<RoleKey, Set<string>>> {
  const grants: Record<string, Set<string>> = {};
  const prisma = {
    $transaction: async (fn: (tx: typeof prisma) => Promise<void>) => fn(prisma),
    $queryRaw: async () => [{ pg_advisory_xact_lock: null }],
    permission: {
      upsert: async ({ where }: { where: { resource_action: Permission } }) => {
        const { resource, action } = where.resource_action;
        return { id: `${resource}:${action}` };
      },
    },
    appRole: {
      findFirst: async ({ where }: { where: { key: string } }) => ({
        id: where.key,
      }),
      create: async () => undefined,
    },
    appRolePermission: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({
        data,
      }: {
        data: Array<{ roleId: string; permissionId: string }>;
      }) => {
        for (const row of data) {
          (grants[row.roleId] ??= new Set()).add(row.permissionId);
        }
        return { count: data.length };
      },
    },
  };

  // Exercise the real seeder so the assertions track what boots into production.
  await new RbacSeeder(prisma as never).seed();
  return grants as Record<RoleKey, Set<string>>;
}

function roleHolds(grants: Set<string>, permission: string): boolean {
  const [resource] = permission.split(':');
  return grants.has(permission) || grants.has(`${resource}:manage`);
}

// The public v1 routes require exactly these permissions (reflected above).
const ALL_PUBLIC_PERMISSIONS = [
  'analytics:read',
  'analytics:update',
  'channels:delete',
  'channels:update',
  'media:create',
  'posts:create',
  'posts:delete',
  'posts:update',
] as const;

// Public permissions each seeded role needs for the actions its dashboard UI
// exposes:
// - Member: create/update posts, upload media, and read analytics; the UI
//   hides post deletion, channel management, and analytics mutations.
// - Editor: manage posts/media/channels and read analytics; analytics mutations
//   require analytics:update, which the seeded editor role intentionally lacks.
// - Admin: every public route permission (public routes need no billing
//   management or organization deletion).
const ROLE_UI_PUBLIC_PERMISSIONS: Record<RoleKey, readonly string[]> = {
  member: ['analytics:read', 'media:create', 'posts:create', 'posts:update'],
  editor: [
    'analytics:read',
    'channels:delete',
    'channels:update',
    'media:create',
    'posts:create',
    'posts:delete',
    'posts:update',
  ],
  admin: [...ALL_PUBLIC_PERMISSIONS],
};

describe('public API role coverage — KAN-2761', () => {
  const handlers = discoverPublicRoutes();
  const permissionHandlers = handlers.filter((handler) => handler.permission);
  const publicPermissions = [
    ...new Set(
      permissionHandlers.map(
        (handler) => `${handler.permission!.resource}:${handler.permission!.action}`,
      ),
    ),
  ].sort();

  let seededGrants: Record<RoleKey, Set<string>>;

  beforeAll(async () => {
    seededGrants = await collectSeededGrants();
  });

  it('discovers the permission-gated public v1 handlers', () => {
    expect(handlers.length).toBeGreaterThan(20);
    expect(permissionHandlers.length).toBeGreaterThan(15);
  });

  it('accounts for every permission required by the public v1 routes', () => {
    expect(publicPermissions).toEqual([...ALL_PUBLIC_PERMISSIONS].sort());
  });

  it.each(['member', 'editor', 'admin'] as const)(
    'seeded %s role holds every public-route permission for actions it can do through the UI',
    async (role) => {
      const missing = ROLE_UI_PUBLIC_PERMISSIONS[role].filter(
        (permission) => !roleHolds(seededGrants[role], permission),
      );
      expect(
        missing,
        `${role} is missing public route permission(s): ${missing.join(', ')}`,
      ).toEqual([]);
    },
  );

  it.each(['member', 'editor', 'admin'] as const)(
    'seeded %s role grants no public-route permission beyond its UI capabilities',
    async (role) => {
      const actual = publicPermissions.filter((permission) =>
        roleHolds(seededGrants[role], permission),
      );
      expect(actual).toEqual([...ROLE_UI_PUBLIC_PERMISSIONS[role]].sort());
    },
  );
});
