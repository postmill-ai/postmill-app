# Team & Roles

Postmill uses role-based access control (RBAC) for every organisation. The **Settings → Team** page shows members, and the **Manage roles** modal defines which permissions each role holds.

## Managing members

The Team page is available when your subscription tier includes team members. From here you can:

- **Invite by email** (`POST /settings/team`) — sends a registration link. You can also choose to copy the link instead of emailing it. The invitation link is valid for one hour and can be used once.
- **Create a user directly** (`POST /settings/team/create-user`) — creates an activated local account with a password and assigns a role immediately. If an account with that email already exists, the request is refused (HTTP 409) — invite the existing user instead.
- **Remove a member** (`DELETE /settings/team/:id`) — removes the membership; the user's account itself is untouched. Bulk remove is available from the data table selection and only selects rows you can manage. You cannot remove your own membership through this route: it returns **403**, so clearing a selection can never delete the caller (or an owner the caller cannot manage).
- **Leave an organization** (`POST /settings/team/leave`) — any member can remove their own
  membership from the organization switcher, including roles without `members:manage` or
  `settings:read`. The last enabled Owner is refused, because leaving would strand the
  organization without an Owner. If you belong to another active organization, the session
  switches to it; otherwise you land on the **No active workspace** page.
- **Change a member's role** via the per-row selector or `PUT /settings/roles/team/:userId/role`.

### Accepting an invitation

- **Already have an account?** Opening the invitation link while signed in adds you to the
  inviting organisation and switches you to it.
- **New to Postmill?** Registering through the invitation link creates your account directly
  inside the inviting organisation with the invited role — no separate personal organisation is
  created. Account creation and membership succeed or fail together.
- **Expired or invalid link** — registration is refused with **Invitation is invalid or expired**;
  ask an owner or admin to send a new invitation. A stale invitation does not block a normal
  sign-in.
- **Workspace at its team-seat limit** — an existing account signs in and sees a notice that the
  workspace can't add members on its current plan; a new account is refused and nothing is created.
  Ask an owner or admin to upgrade the plan, buy more seats, or remove a member first.
- **No active workspace** — if your account no longer belongs to any active organisation (for
  example, you were removed), you see a **No active workspace** page with a sign-out button. Ask a
  workspace owner for a new invitation, or sign in with a different account.

On the API, reading the team roster (`GET /settings/team`) requires `members:read`. Inviting, creating, and removing members (`/settings/team/*`) and role assignment (`/settings/roles/*`) all require `members:manage`. Only an **Owner** can change or remove another Owner.

An organisation must always keep at least one enabled **Owner**. Removing the last Owner, or deleting your own account while you are the last Owner of a shared organisation, is refused. Promote another member to Owner first; the organization's data and the other members' access stay intact.

If a former member later deletes their account, the designs they created are deleted with it, but the design versions they saved on teammates' designs are kept — anonymized, with no creator attached.

## System roles

Every organisation is seeded with five system roles. They cannot be edited or deleted.

| Role | Permissions |
|------|-------------|
| **Owner** | `manage` on every resource, including billing and organisation deletion. The creator of the organisation is the owner. |
| **Admin** | All actions on all resources **except** `billing:manage`, `organization:delete`, and `organization:manage`. |
| **Editor** | Full CRUD on **posts**, **media**, **channels**, **comments**, and **brands**; read access to **analytics**. |
| **Member** | Create, read, and update **posts** (no delete); create, read, update, and delete **media**; read **analytics**, **comments**, and **brands**. |
| **Viewer** | Read-only access to every resource. |

## Custom roles

Any member with `members:manage` can create custom roles from the **Manage roles** modal (`POST /settings/roles`). A custom role needs:

- a unique `key` within the organisation,
- a display `name`,
- an optional description,
- at least one permission ID.

Custom roles can be updated (`PUT /settings/roles/:id`) and deleted (`DELETE /settings/roles/:id`). You cannot modify system roles.

## Permission model

The permission catalog contains 90 entries: 18 resources × 5 actions.

**Resources:** `posts`, `media`, `channels`, `analytics`, `comments`, `webhooks`, `autopost`, `settings`, `organization`, `members`, `brands`, `ai-config`, `media-config`, `storage-config`, `shortlink-config`, `billing`, `notifications`, `oauth_apps`.

**Actions:** `create`, `read`, `update`, `delete`, `manage`.

`manage` is a shorthand: the `OrgRbacGuard` accepts `resource:manage` for any action on that resource, so a role with `posts:manage` can create, read, update, and delete posts.

You can inspect the full catalog with `GET /settings/roles/permissions`.

## Effective permissions

`GET /settings/roles/me` returns the current user's role key and the flat list of granted permissions (for example `posts:create`, `media:read`). The frontend uses this list to hide UI surfaces the user cannot use. Platform super-admins bypass org-scoped RBAC entirely.

On the main pages, a read-only role (such as **Viewer**) still sees all content but not the controls that change it. For example: campaign create, edit, copy, archive, and delete need `posts:create`, `posts:update`, or `posts:delete`; creating posts from the calendar or from Home's schedule gaps needs `posts:create` and dragging posts needs `posts:update`; **Pause all posts** needs `posts:manage`; watchlist add, toggle, and remove need `analytics:update`; brand create and delete need `brands:create` and `brands:delete`; **Upload** in Files needs `media:create`; and **Sync now** in the Inbox needs `comments:update`.

## RBAC vs billing gating

The two gates are orthogonal:

- **RBAC** (`@RequirePermission` + `OrgRbacGuard`) returns **HTTP 403** when the member lacks the required permission.
- **Billing** (`@CheckPolicies` + `PoliciesGuard`) returns **HTTP 402** when the organisation's plan does not include the feature.

A route can enforce both. Super-admins bypass RBAC but not billing.

## Audit trail

Role creates/updates/deletes and member role assignments are written to the organisation audit log on a best-effort basis; an audit failure never blocks the underlying action.

> See also [Settings](./settings.md) for the settings layout, [Subscription & Billing](./subscription-and-billing.md) for team-member limits, and [Operations Guide → Security](../operations-guide/security.md) for access-control invariants.

> Verified against v1.7.0
