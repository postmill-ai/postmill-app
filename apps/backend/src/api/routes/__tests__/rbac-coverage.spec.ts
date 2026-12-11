import { describe, it, expect } from 'vitest';
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA, GUARDS_METADATA } from '@nestjs/common/constants';
import fs from 'fs';
import path from 'path';

import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

// Org-resource controllers whose mutating routes MUST carry @RequirePermission
// (RBAC) — @CheckPolicies alone is the billing gate and does not count. Kept as static imports so Nest/reflect-metadata is deterministic.
import { IntegrationsController } from '../integrations.controller';
import { CampaignsController } from '../campaigns.controller';
import { CalendarShareController } from '../calendar-share.controller';
import { SocialCommentsController } from '../social-comments.controller';
import { AiUserController } from '../ai-user.controller';
import { RolesController } from '../roles.controller';
import { PublicAnalyticsV1Controller } from '../../../public-api/routes/v1/public.analytics.v1.controller';
import { PublicIntegrationsController } from '../../../public-api/routes/v1/public.integrations.controller';
import { AnnouncementsController } from '../announcements.controller';
import { AutopostController } from '../autopost.controller';
import { BillingController } from '../billing.controller';
import { BrandsController } from '../brands.controller';
import { ChannelConfigPerTenantController } from '../channel-config.per-tenant.controller';
import { ContentPackController } from '../content-pack.controller';
import { CopilotController } from '../copilot.controller';
import { DashboardController } from '../dashboard.controller';
import { DeepgramController } from '../deepgram.controller';
import { DesignController } from '../design.controller';
import { DesignShareController } from '../design-share.controller';
import { DesignTemplateController } from '../design.controller';
import { DesignerProxyController } from '../design.controller';
import { DesignRenderFrameController } from '../design.controller';
import { FederationAuthorizedController } from '../federation.controller';
import { EnterpriseController } from '../enterprise.controller';
import { FilesController } from '../files.controller';
import { HeyGenController } from '../heygen.controller';
import { MediaController } from '../media.controller';
import { MediaDefaultsController } from '../media-defaults.controller';
import { MediaProviderController } from '../media-provider.controller';
import { MediaStudioController } from '../media-studio.controller';
import { OrgAiSettingsController } from '../org-ai-settings.controller';
import { OrgShortLinkSettingsController } from '../org-shortlink-settings.controller';
import { OrgVpnSettingsController } from '../org-vpn-settings.controller';
import { CommsSettingsController } from '../comms-settings.controller';
import { OrganizationsController } from '../organizations.controller';
import { PostsController } from '../posts.controller';
import { ProvidersController } from '../providers.controller';
import { RagController } from '../rag.controller';
import { ReplicateStudioController } from '../replicate-studio.controller';
import { SetsController } from '../sets.controller';
import { SettingsController } from '../settings.controller';
import { SetupController } from '../setup.controller';
import { SignatureController } from '../signature.controller';
import { StockMediaController } from '../stock-media.controller';
import { StorageController } from '../storage.controller';
import { WebhookController } from '../webhooks.controller';
import { AiDesignerController } from '../ai-designer.controller';
import { AiModerateController } from '../ai-moderate.controller';
import { OrgPortabilityController } from '../org-portability.controller';
import { OrgImportController } from '../org-import.controller';
import { TemplateStoreController } from '../template-store.controller';

// ---------------------------------------------------------------------------
// S-06 — RBAC coverage regression test.
//
// `OrgRbacGuard` is global but ALLOW-BY-DEFAULT: a mutating route with no
// @RequirePermission metadata ships open. This test makes that safe by
// construction — it reflects over each org-resource controller's
// @Post/@Put/@Patch/@Delete handlers and asserts every mutating handler EITHER
// carries the metadata (or its controller carries class-level metadata) OR is
// on an explicit, justified allowlist. A newly-added ungated mutation fails here
// until it is gated or deliberately allowlisted.
// ---------------------------------------------------------------------------

// Controllers that are exempt in their entirety (every route is caller-self-scoped or
// a public/webhook entrypoint — there is no org resource to gate by role).
const SELF_SCOPED_CONTROLLERS = new Set<string>([
  // /user/* — every mutation targets the authenticated user's own profile, password,
  // sessions, org membership, or impersonation (super-admin checked in-handler).
  'UsersController',
  // /user/api-keys/* — a user managing their own API keys.
  'ApiKeysController',
  // /notifications/* — a user marking their own notifications read / managing prefs / push tokens.
  'NotificationsController',
  // /user/oauth-app/* — a user managing their own OAuth app authorizations.
  'OAuthAppController',
  // /user/approved-apps/* — a user managing their own approved apps.
  'ApprovedAppsController',
]);

// Super-admin controllers: the class-level gate is SuperAdminGuard, not RBAC.
const ADMIN_CONTROLLERS = new Set<string>([
  'AiSettingsController',
  'AdminDefaultsController',
  'AdminNotificationsController',
  'AdminProvidersController',
  'AdminOrgsController',
  'AdminLifetimeCodesController',
]);

// Public, unauthenticated, or external-callback controllers.
const PUBLIC_CONTROLLERS = new Set<string>([
  'AuthController',
  'NoAuthIntegrationsController',
  'PublicController',
  'StripeController',
  // Vendor webhooks: authenticated by the provider signature (PaymentsService.handleWebhook).
  'PaymentsWebhooksController',
  'EmailWebhooksController',
  'MediaJobsWebhookController',
  'CommsWebhooksController',
  'CommsOauthController',
  // Meta deauthorize / data-deletion callbacks: authenticated by signed_request HMAC only.
  'MetaCallbacksController',
  // Anonymous integrations catalogue read by the marketing site (no org data, no fingerprinting fields).
  'PublicCatalogController',
  'OAuthController',
  'OAuthAuthorizedController',
  // Postmill ID federation: discovery/JWKS/authorize-metadata are anonymous; token
  // exchange is PKCE-authenticated; userinfo is Bearer posf_-authenticated;
  // install-template is Bearer posf_-authenticated AND scope-gated
  // (templates:install, checked against the grant's persisted scope on every
  // call) — token auth, not session, so org RBAC does not apply. The
  // session-authenticated consent controller is classified as org-resource below.
  'FederationDiscoveryController',
  'FederationController',
  'OrgPortabilityDownloadController',
  'PublicDesignShareController',
]);

// Operational / health / root controllers.
const OPS_CONTROLLERS = new Set<string>([
  'MonitorController',
  'HealthController',
  'RootController',
]);

// Org-resource controllers that have mutating handlers and must be covered.
const ORG_RESOURCE_CONTROLLERS: Array<{ name: string; ctor: any }> = [
  { name: 'IntegrationsController', ctor: IntegrationsController },
  { name: 'CampaignsController', ctor: CampaignsController },
  { name: 'CalendarShareController', ctor: CalendarShareController },
  { name: 'SocialCommentsController', ctor: SocialCommentsController },
  { name: 'AiUserController', ctor: AiUserController },
  { name: 'RolesController', ctor: RolesController },
  { name: 'PublicAnalyticsV1Controller', ctor: PublicAnalyticsV1Controller },
  { name: 'PublicIntegrationsController', ctor: PublicIntegrationsController },
  { name: 'AnnouncementsController', ctor: AnnouncementsController },
  { name: 'AutopostController', ctor: AutopostController },
  { name: 'BillingController', ctor: BillingController },
  { name: 'BrandsController', ctor: BrandsController },
  { name: 'ChannelConfigPerTenantController', ctor: ChannelConfigPerTenantController },
  { name: 'ContentPackController', ctor: ContentPackController },
  { name: 'CopilotController', ctor: CopilotController },
  { name: 'DashboardController', ctor: DashboardController },
  { name: 'DeepgramController', ctor: DeepgramController },
  { name: 'DesignController', ctor: DesignController },
  { name: 'DesignShareController', ctor: DesignShareController },
  { name: 'DesignTemplateController', ctor: DesignTemplateController },
  { name: 'DesignerProxyController', ctor: DesignerProxyController },
  { name: 'DesignRenderFrameController', ctor: DesignRenderFrameController },
  { name: 'EnterpriseController', ctor: EnterpriseController },
  { name: 'FilesController', ctor: FilesController },
  { name: 'FederationAuthorizedController', ctor: FederationAuthorizedController },
  { name: 'HeyGenController', ctor: HeyGenController },
  { name: 'MediaController', ctor: MediaController },
  { name: 'MediaDefaultsController', ctor: MediaDefaultsController },
  { name: 'MediaProviderController', ctor: MediaProviderController },
  { name: 'MediaStudioController', ctor: MediaStudioController },
  { name: 'OrgAiSettingsController', ctor: OrgAiSettingsController },
  { name: 'OrgShortLinkSettingsController', ctor: OrgShortLinkSettingsController },
  { name: 'OrgVpnSettingsController', ctor: OrgVpnSettingsController },
  { name: 'CommsSettingsController', ctor: CommsSettingsController },
  { name: 'OrganizationsController', ctor: OrganizationsController },
  { name: 'PostsController', ctor: PostsController },
  { name: 'ProvidersController', ctor: ProvidersController },
  { name: 'RagController', ctor: RagController },
  { name: 'ReplicateStudioController', ctor: ReplicateStudioController },
  { name: 'SetsController', ctor: SetsController },
  { name: 'SettingsController', ctor: SettingsController },
  { name: 'SetupController', ctor: SetupController },
  { name: 'SignatureController', ctor: SignatureController },
  { name: 'StockMediaController', ctor: StockMediaController },
  { name: 'StorageController', ctor: StorageController },
  { name: 'WebhookController', ctor: WebhookController },
  { name: 'AiDesignerController', ctor: AiDesignerController },
  { name: 'AiModerateController', ctor: AiModerateController },
  { name: 'OrgPortabilityController', ctor: OrgPortabilityController },
  { name: 'OrgImportController', ctor: OrgImportController },
  { name: 'TemplateStoreController', ctor: TemplateStoreController },
];

// Specific handlers that are intentionally NOT RBAC-gated, keyed `Controller.method`.
// Every entry must carry a justification. New org-resource mutations must default to
// @RequirePermission; add here only when the route is genuinely public,
// super-admin-only, an external handshake, or transient/no-persistence.
const INTENTIONALLY_UNGATED = new Set<string>([
  // Federation consent is session-authenticated, but its RBAC requirement depends on
  // the requested scopes: identity-only sign-in must stay available to read-only
  // members, while `templates:install` is checked in FederationService against the
  // granting member's CURRENT media:create/media:manage — at consent and on every
  // install. Deny must also stay available to every member.
  'FederationAuthorizedController.approveOrDeny',

  // Stateless external onboarding handshake — registers a Moltbook agent with the
  // external service and returns a claim URL/api key. Mutates no org resource.
  'IntegrationsController.moltbookRegister',

  // Ephemeral AI generation/search routes (B2): billing- + throttle-gated, not RBAC.
  // They produce transient output and persist no governed org config.
  'AiUserController.createMediaJob',
  'AiUserController.generateHashtags',
  'AiUserController.draftCommentReply',
  'AiUserController.bestTimeToPost',
  'AiUserController.repurposeContent',
  'AiUserController.checkCompliance',
  'AiUserController.translateContent',
  'AiUserController.searchBrandMemory',
  'AiUserController.generateVariants',
  // Inline composer completion: returns one throwaway sentence, writes nothing.
  'AiUserController.suggestCompletion',

  // Announcements are global/platform-level and are restricted to super-admin via an
  // in-handler `isSuperAdmin` check (the org RBAC guard does not apply here).
  'AnnouncementsController.createAnnouncement',
  'AnnouncementsController.deleteAnnouncement',

  // Stateless outbound fetch triggered by the UI; no org config is mutated.
  'AutopostController.sendWebhook',

  // Render-worker progress sink: token-gated (verifyMediaJobWebhookToken against the
  // job's org from the Redis payload), writes only an ephemeral progress key.
  'DesignRenderFrameController.renderProgress',

  // Billing self-service endpoints (discount, trial finish, checkout, proration preview).
  // These are intentionally open to any authenticated org member managing their own
  // subscription; every other billing mutation carries @RequirePermission('billing', 'manage').
  'BillingController.applyDiscount',
  'BillingController.finishTrial',
  'BillingController.embedded',
  'BillingController.subscribe',
  'BillingController.prorate',

  // Enterprise onboarding/integration handshake endpoints. Auth is via signed JWT +
  // API-key hash, not org RBAC.
  'EnterpriseController.createUser',
  'EnterpriseController.redirectParams',
  'EnterpriseController.deleteChannel',

  // Transient post validation — parses and checks posts, persists nothing.
  'PostsController.validatePosts',
  // Same validation plus per-channel warnings for the composer — persists nothing.
  'PostsController.preflightCheck',

  // Signatures lack a dedicated RBAC resource in the current seed; CRUD + usage tracking
  // is unrestricted within the org until a signatures permission is added.
  'SignatureController.trackUsage',
  'SignatureController.createSignature',
  'SignatureController.updateSignature',
  'SignatureController.deleteSignature',

  // Super-admin-only quota endpoint; gated by `@UseGuards(SuperAdminGuard)`.
  'StorageController.setOrgQuota',

  // Transient short-link classifier — inspects message text and returns a
  // boolean recommendation; persists no org config.
  'PostsController.shouldShortlink',

  // Transient text-splitting utility for the composer — no persistence.
  'PostsController.separatePosts',

  // Stateless AI guardrail check — returns moderation result, persists nothing.
  'AiModerateController.moderate',

  // CopilotKit composer/sidebar LLM proxy (billing-, budget- and throttle-gated):
  // server-side it only streams model output; any write the UI performs off the
  // back of it goes through the normal RBAC-gated REST routes. (`/copilot/agent`,
  // whose server-side tools DO write, carries @RequirePermission('posts','create').)
  'CopilotController.chatAgent',
]);

const MUTATING = new Set<number>([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

const ROUTES_DIR = path.resolve(__dirname, '..');

function discoverControllerClassNames(): string[] {
  const names: string[] = [];
  for (const file of fs.readdirSync(ROUTES_DIR)) {
    if (!file.endsWith('.controller.ts')) continue;
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), 'utf8');
    const matches = source.match(/^export class (\w+Controller)/gm);
    if (matches) {
      for (const m of matches) {
        names.push(m.replace(/^export class /, ''));
      }
    }
  }
  return names;
}

interface MutatingHandler {
  controller: string;
  method: string;
  httpMethod: number;
  gated: boolean;
  exempt: boolean;
}

// RBAC gating means @RequirePermission metadata (enforced by OrgRbacGuard → 403).
// @CheckPolicies is the orthogonal BILLING gate (PoliciesGuard → 402) and does NOT
// restrict by role — a viewer on a paid plan passes it — so it does not count here.
function isGated(ctor: any, handler: any): boolean {
  const classRequire = Reflect.getMetadata(REQUIRE_PERMISSION_KEY, ctor);
  const methodRequire = Reflect.getMetadata(REQUIRE_PERMISSION_KEY, handler);
  return !!(classRequire || methodRequire);
}

function collectMutatingHandlers(): MutatingHandler[] {
  const out: MutatingHandler[] = [];
  for (const { name, ctor } of ORG_RESOURCE_CONTROLLERS) {
    const proto = ctor.prototype;
    for (const methodName of Object.getOwnPropertyNames(proto)) {
      if (methodName === 'constructor') continue;
      const handler = proto[methodName];
      if (typeof handler !== 'function') continue;

      const httpMethod = Reflect.getMetadata(METHOD_METADATA, handler);
      // Only Nest route handlers carry METHOD_METADATA.
      if (httpMethod === undefined) continue;
      if (!MUTATING.has(httpMethod)) continue;

      const key = `${name}.${methodName}`;
      const gated = isGated(ctor, handler);
      const exempt = INTENTIONALLY_UNGATED.has(key);

      out.push({ controller: name, method: methodName, httpMethod, gated, exempt });
    }
  }
  return out;
}

describe('RBAC coverage — every org-resource mutation is gated or explicitly allowlisted', () => {
  const handlers = collectMutatingHandlers();

  it('discovers mutating route handlers across the curated controllers', () => {
    // Sanity: reflection actually found routes (guards against a metadata-key regression
    // silently turning the whole test into a no-op).
    expect(handlers.length).toBeGreaterThan(20);
  });

  it('every controller file is categorized (org-resource, self-scoped, admin, public, or ops)', () => {
    const discovered = discoverControllerClassNames();
    const known = new Set<string>([
      ...SELF_SCOPED_CONTROLLERS,
      ...ADMIN_CONTROLLERS,
      ...PUBLIC_CONTROLLERS,
      ...OPS_CONTROLLERS,
      ...ORG_RESOURCE_CONTROLLERS.map((c) => c.name),
    ]);
    const uncategorized = discovered.filter((name) => !known.has(name));
    expect(
      uncategorized,
      `Found controller(s) not categorized in rbac-coverage.spec.ts. ` +
        `Add each to the appropriate set (org-resource / self-scoped / admin / public / ops):\n` +
        uncategorized.join('\n')
    ).toEqual([]);
  });

  it('every mutating handler carries @RequirePermission (RBAC, not just @CheckPolicies billing) OR is on the intentional allowlist', () => {
    const offenders = handlers
      .filter((h) => !h.gated && !h.exempt)
      .map((h) => `${h.controller}.${h.method}`);

    expect(
      offenders,
      `Ungated mutating route(s) found. Add @RequirePermission(resource, action) ` +
        `(@CheckPolicies is the billing gate, not RBAC), or if genuinely intentionally ungated, add to ` +
        `INTENTIONALLY_UNGATED with a justification:\n` +
        offenders.join('\n')
    ).toEqual([]);
  });

  it('the allowlist names only handlers that are actually ungated', () => {
    // A stale entry for a handler that already carries @RequirePermission would let a
    // later removal of that gate pass the check above unnoticed.
    const stale = handlers
      .filter((h) => h.exempt && h.gated)
      .map((h) => `${h.controller}.${h.method}`);
    expect(
      stale,
      `INTENTIONALLY_UNGATED lists handler(s) that carry @RequirePermission. Remove them:\n` +
        stale.join('\n')
    ).toEqual([]);
  });

  it.each([
    ['IntegrationsController', IntegrationsController],
    ['PublicIntegrationsController', PublicIntegrationsController],
  ])('%s authorizes the state-changing OAuth-start GET', (_name, ctor) => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      ctor.prototype.getIntegrationUrl,
    ) ?? [];
    expect(guards.map((guard: any) => guard.name)).toContain('ChannelOAuthGuard');
  });

  it('the named org-resource controllers have every mutation RBAC-gated (no allowlist leakage)', () => {
    // Controllers that must not rely on INTENTIONALLY_UNGATED for any mutating route.
    const gatedControllers = [
      'PublicAnalyticsV1Controller',
      'PublicIntegrationsController',
      'CampaignsController',
      'ChannelConfigPerTenantController',
      'ContentPackController',
      'DashboardController',
      'DeepgramController',
      'DesignController',
      'DesignShareController',
      'DesignTemplateController',
      'FilesController',
      'HeyGenController',
      'MediaController',
      'MediaDefaultsController',
      'MediaProviderController',
      'MediaStudioController',
      'OrgAiSettingsController',
      'OrgShortLinkSettingsController',
      'OrgVpnSettingsController',
      'CommsSettingsController',
      'OrganizationsController',
      'ReplicateStudioController',
      'RolesController',
      'SetsController',
      'SettingsController',
      'SetupController',
      'StockMediaController',
      'BrandsController',
      'AiDesignerController',
    ];
    for (const name of gatedControllers) {
      const ungated = handlers
        .filter(
          (h) =>
            h.controller === name && !h.gated && !INTENTIONALLY_UNGATED.has(`${h.controller}.${h.method}`)
        )
        .map((h) => h.method);
      expect(ungated, `${name} has an ungated mutation`).toEqual([]);

      const leaked = [...INTENTIONALLY_UNGATED].filter((key) => key.startsWith(`${name}.`));
      expect(
        leaked,
        `${name} must not rely on INTENTIONALLY_UNGATED — remove the allowlist entry or remove the controller from this list`
      ).toEqual([]);
    }
  });
});
