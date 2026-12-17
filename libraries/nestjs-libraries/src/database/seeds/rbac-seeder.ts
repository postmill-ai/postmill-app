import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';

const RESOURCES = [
  'posts', 'media', 'channels', 'analytics', 'comments', 'webhooks',
  'autopost', 'settings', 'organization', 'members', 'brands',
  'ai-config', 'media-config', 'storage-config', 'shortlink-config', 'billing',
  'notifications', 'oauth_apps',
] as const;

const ACTIONS = ['create', 'read', 'update', 'delete', 'manage'] as const;

const ROLES = [
  { key: 'owner', name: 'Owner', description: 'Full access to all resources and settings' },
  { key: 'admin', name: 'Admin', description: 'Full access except billing management and organization deletion' },
  { key: 'editor', name: 'Editor', description: 'Create and manage posts, media, channels, and comments; read analytics' },
  { key: 'member', name: 'Member', description: 'Create and edit posts and media; read analytics and comments' },
  { key: 'viewer', name: 'Viewer', description: 'Read-only access to all resources' },
] as const;

const ROLE_PERMISSIONS: Record<string, { resource: string; action: string }[]> = {
  owner: RESOURCES.map(r => ({ resource: r, action: 'manage' })),
  admin: RESOURCES.flatMap(r =>
    ACTIONS
      .filter(a => !(r === 'billing' && a === 'manage'))
      // Exclude the `organization:manage` WILDCARD too, not just `:delete` — the
      // guard treats `resource:manage` as implying every action (incl. delete),
      // so granting `organization:manage` silently hands admin org-deletion,
      // contradicting the role ("except … organization deletion"). Mirrors the
      // billing exclusion above (which drops the `manage` wildcard). Admin keeps
      // organization create/read/update.
      .filter(a => !(r === 'organization' && (a === 'delete' || a === 'manage')))
      .map(a => ({ resource: r, action: a }))
  ),
  editor: [
    ...(['posts', 'media', 'channels', 'comments', 'brands'] as const).flatMap(r =>
      ACTIONS.map(a => ({ resource: r, action: a }))
    ),
    { resource: 'analytics', action: 'read' },
  ],
  member: [
    { resource: 'posts', action: 'create' },
    { resource: 'posts', action: 'read' },
    { resource: 'posts', action: 'update' },
    { resource: 'media', action: 'read' },
    { resource: 'media', action: 'create' },
    // media:update/delete: create-without-update left members able to POST a
    // design but unable to ever save it again — every autosave PUT 403'd
    // (Sentry POSTMILL-APP-1N), and file moves/renames plus design/folder
    // deletes were denied too. A member who can create media must be able to
    // maintain it.
    { resource: 'media', action: 'update' },
    { resource: 'media', action: 'delete' },
    { resource: 'analytics', action: 'read' },
    { resource: 'comments', action: 'read' },
    { resource: 'brands', action: 'read' },
  ],
  viewer: RESOURCES.map(r => ({ resource: r, action: 'read' })),
};

// PostgreSQL advisory-lock key for boot-time RBAC seeding. Every replica uses the
// same constant, so only one of them can seed system roles at a time. The lock is
// transaction-scoped (`pg_advisory_xact_lock`) and released on commit/rollback.
const RBAC_SEED_LOCK_ID = BigInt('7310051039');

@Injectable()
export class RbacSeeder {
  constructor(private prisma: PrismaService) {}

  async seed() {
    try {
      await this._seedWithLock();
    } catch (error) {
      // During a rolling deploy an older replica (without the advisory lock) can
      // win the insert race, making this transaction fail on the new partial
      // unique index. The failed transaction has rolled back, so retry once:
      // the second attempt finds the role the other replica committed.
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      ) {
        throw error;
      }
      await this._seedWithLock();
    }
  }

  private async _seedWithLock() {
    // Serialize the whole seed across replicas. System roles have a NULL
    // `organizationId`, so the ordinary (organizationId, key) unique index cannot
    // stop two concurrent boots from inserting the same (NULL, owner) role —
    // PostgreSQL treats NULLs as distinct. Acquiring this transaction-scoped lock
    // before the find-or-create makes concurrent boots converge to one canonical
    // role; the partial unique index added in migration
    // 20261212000000_reconcile_system_roles is the database-level backstop.
    //
    // Permission upserts run inside the same transaction so they are serialized
    // too. Seeding is cheap but can take longer than Prisma's 5s default on a slow
    // first boot, so give it a generous timeout.
    await this.prisma.$transaction(
      async (tx) => {
        // Cast the void result to text: Prisma cannot deserialize a `void` column.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${RBAC_SEED_LOCK_ID}::bigint)::text AS locked`;

        const permissionIds = new Map<string, string>();

        for (const resource of RESOURCES) {
          for (const action of ACTIONS) {
            const { id } = await tx.permission.upsert({
              where: { resource_action: { resource, action } },
              update: {},
              create: { resource, action, description: `Can ${action} ${resource}` },
            });
            permissionIds.set(`${resource}:${action}`, id);
          }
        }

        for (const { key, name, description } of ROLES) {
          // Prisma can't target a compound-unique `where` that includes a NULL column
          // (`organizationId` is null for system-template roles), so upsert isn't usable
          // here — find-or-create the system role instead. The advisory lock above
          // makes this read-then-create safe across concurrent replicas.
          const role =
            (await tx.appRole.findFirst({
              where: { organizationId: null, key, isSystem: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            })) ??
            (await tx.appRole.create({
              data: { key, name, description, isSystem: true, organizationId: null },
            }));

          const perms = ROLE_PERMISSIONS[key];
          const desiredIds = perms.map(
            p => permissionIds.get(`${p.resource}:${p.action}`)!
          );

          // Reconcile, don't just append: system-template roles are canonical
          // (`isSystem`, non-editable by operators), so remove any grant that's no
          // longer in the role's definition before adding the missing ones. Without
          // this, a previously-seeded stale grant (e.g. the legacy
          // admin→`organization:manage`) would persist on existing deployments even
          // after the definition above is corrected. Scoped to this null-org template
          // role only — per-org custom roles (`isSystem:false`) are never touched.
          await tx.appRolePermission.deleteMany({
            where: { roleId: role.id, permissionId: { notIn: desiredIds } },
          });

          await tx.appRolePermission.createMany({
            data: desiredIds.map(permissionId => ({ roleId: role.id, permissionId })),
            skipDuplicates: true,
          });
        }
      },
      { maxWait: 30_000, timeout: 120_000 },
    );
  }
}
