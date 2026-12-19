import {
  Logger,
  Controller,
  Get,
  Post,
  Req,
  Res,
  Query,
  Param,
  Headers,
  HttpException,
  HttpStatus,
  ConflictException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import {
  CopilotRuntime,
  copilotRuntimeNodeHttpEndpoint,
  copilotRuntimeNestEndpoint,
} from '@copilotkit/runtime';
import { BuiltInAgent } from '@copilotkit/runtime/v2';
import { ApiHeader } from '@nestjs/swagger';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { MastraAgent } from '@ag-ui/mastra';
import { MastraService } from '@postmill-ai/nestjs-libraries/chat/mastra.service';
import { Request, Response } from 'express';
import { RequestContext } from '@mastra/core/di';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { AuthorizationActions, Sections } from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { AIModelProvider } from '@postmill-ai/nestjs-libraries/ai/ai-model.provider';
import { BudgetExceeded, GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { FeatureFlagsService } from '@postmill-ai/nestjs-libraries/feature-flags';
import { RolesService } from '@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service';
import {
  CommsConfirmationGate,
  type UiExecutionError,
} from '@postmill-ai/nestjs-libraries/chat/tools/comms-confirmation.gate';

/** Stable machine code for a confirmation already used with a different idempotency key. */
export const CONFIRMATION_IDEMPOTENCY_CONFLICT_CODE =
  'confirmation_idempotency_conflict';
/** Stable machine code for a confirmation that is currently executing. */
export const CONFIRMATION_EXECUTING_CODE = 'confirmation_executing';
/** Stable machine code for a persisted failed outcome (original response and replays). */
export const CONFIRMATION_OUTCOME_FAILED_CODE = 'confirmation_outcome_failed';

export type AgentRequestContext = {
  // Set by @ag-ui/mastra from the CopilotKit readables, never by this controller.
  'ag-ui'?: string;
  organization: string;
  user: string;
  ui: string;
  access: string;
};

@Controller('/copilot')
export class CopilotController {
  constructor(
    private _mastraService: MastraService,
    private _aiModelProvider: AIModelProvider,
    private _featureFlagsService: FeatureFlagsService,
    private _rolesService: RolesService,
    private _confirmationGate: CommsConfirmationGate,
  ) {}

  // The CopilotKit runtime (GraphQL Yoga under the hood) writes its own
  // permissive `Access-Control-Allow-Origin: *`, overriding Nest's global CORS.
  // A wildcard is INVALID for credentialed (cookie) requests — the browser
  // blocks the response ("blocked by CORS policy"), which is exactly what the
  // frontend's `<CopilotKit credentials="include">` handshake sends. Reflect the
  // request origin + credentials so the credentialed request is allowed. Yoga
  // sets the header via res.setHeader / res.writeHead, so intercept both.
  private _reflectCredentialedCors(req: Request, res: Response) {
    const origin = req.headers.origin as string | undefined;
    if (!origin) return;
    const setHeader = res.setHeader.bind(res);
    const rewrite = (name: any, value: any): any =>
      String(name).toLowerCase() === 'access-control-allow-origin' && value === '*'
        ? origin
        : value;
    // Yoga may set the header via setHeader(...) or via a writeHead(status, {...})
    // headers object — cover both, swapping the wildcard for the request origin
    // and always asserting Allow-Credentials.
    (res as any).setHeader = (name: string, value: any) => {
      const v = rewrite(name, value);
      if (v !== value) setHeader('Access-Control-Allow-Credentials', 'true');
      return setHeader(name, v);
    };
    const writeHead = res.writeHead.bind(res);
    (res as any).writeHead = (statusCode: number, ...rest: any[]) => {
      const headers = rest.find((a) => a && typeof a === 'object');
      if (headers) {
        for (const k of Object.keys(headers)) headers[k] = rewrite(k, headers[k]);
        headers['Access-Control-Allow-Credentials'] = 'true';
      }
      return writeHead(statusCode, ...(rest as [any]));
    };
  }

  /**
   * The model behind `/copilot/chat`. Since @copilotkit/runtime 1.69 the
   * single-route transport never calls a service adapter's `process()` — it
   * runs an agent, so a runtime without `agents` auto-builds one from the
   * adapter and throws `CopilotApiDiscoveryError` when the adapter cannot
   * name its model (Sentry POSTMILL-APP-D: every LangChainAdapter provider).
   * Passing an explicit BuiltInAgent on the org's governed model sidesteps
   * the adapter zoo entirely and restores the gates the old `process()` proxy
   * used to apply: budget check + usage recording (`languageModel`) and prompt
   * guardrails + telemetry (`governedLanguageModel`).
   */
  private async _chatModel(orgId?: string) {
    await this._assertAgentConfigured(orgId);
    return this._aiModelProvider.governedLanguageModel('agent', orgId);
  }

  private async _assertAgentConfigured(orgId?: string) {
    const resolved = await this._aiModelProvider.resolveConfigForScope('agent', orgId);
    if (!resolved) {
      throw new HttpException('AI is not configured for this organization. Go to Settings → AI to configure a provider.', HttpStatus.UNPROCESSABLE_ENTITY);
    }
  }

  private _mapAiError(err: unknown, surface: string): void {
    if (err instanceof HttpException) throw err;
    if (err instanceof BudgetExceeded) {
      // `error: 'BudgetExceeded'` is what the frontend's ai-error-display keys on;
      // `message` carries the reason (org_budget_exceeded / provider_budget_exceeded).
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, error: 'BudgetExceeded', message: err.message },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (err instanceof GuardrailViolation) {
      throw new HttpException(err.message, HttpStatus.UNPROCESSABLE_ENTITY);
    }
    Logger.warn(`AI configuration not available, ${surface} will not work: ${(err as Error)?.message}`);
  }

  @Post('/chat')
  @CheckPolicies([AuthorizationActions.Create, Sections.MCP])
  async chatAgent(
    @Req() req: Request,
    @Res() res: Response,
    @GetOrgFromRequest() organization?: Organization,
  ) {
    if (this._featureFlagsService.isDisabled('agent')) {
      return res.status(422).json({ error: 'AI agent is disabled' });
    }

    try {
      const model = await this._chatModel(organization?.id);
      const copilotRuntimeHandler = copilotRuntimeNodeHttpEndpoint({
        endpoint: '/copilot/chat',
        runtime: new CopilotRuntime({
          agents: { default: new BuiltInAgent({ model }) } as any,
        }),
      });

      this._reflectCredentialedCors(req, res);
      return copilotRuntimeHandler(req, res);
    } catch (err) {
      this._mapAiError(err, 'chat');
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'AI configuration not available' });
      return;
    }
  }

  @Post('/agent')
  @CheckPolicies([AuthorizationActions.Create, Sections.MCP])
  // `@RequirePermission` gates entry (and keeps the route covered by the RBAC
  // sweep), but it is NOT the tools' authorization: every tool re-checks the
  // acting member's effective resource/action below via the permissions
  // resolved here. The old blanket `posts:create`-only gate let a custom role
  // delete posts, update campaigns, or read analytics/comments/media it could
  // not reach through the equivalent REST routes.
  @RequirePermission('posts', 'create')
  async agent(
    @Req() req: Request,
    @Res() res: Response,
    @GetOrgFromRequest() organization: Organization,
    @GetUserFromRequest() user: User
  ) {
    if (this._featureFlagsService.isDisabled('agent')) {
      return res.status(422).json({ error: 'AI agent is disabled' });
    }

    try {
      await this._assertAgentConfigured(organization.id);

      // Resolve the member's current role once per turn. Tool calls read this
      // snapshot; they never re-interpret `user` mode as universal access.
      // Super-admins bypass org RBAC exactly like OrgRbacGuard.
      const effective = user.isSuperAdmin
        ? { role: 'super-admin', permissions: [] as string[] }
        : await this._rolesService.getEffectivePermissions(organization.id, user.id);
      if (!effective) {
        throw new ForbiddenException('Not a member of this organization');
      }

      const mastra = await this._mastraService.mastra();
      const requestContext = new RequestContext<AgentRequestContext>();
      // Only the identity/access keys are set here. Page context (`ag-ui`) is
      // set exclusively by `@ag-ui/mastra` from the CopilotKit readables. The
      // former `integrations`/`media` keys came from the GraphQL-era
      // `body.variables.properties` envelope (gone since CopilotKit 1.69's
      // single-route transport) and were read by no tool — removed.
      requestContext.set('organization', JSON.stringify(organization));
      requestContext.set('user', JSON.stringify({ id: user.id }));
      requestContext.set('ui', 'true');
      requestContext.set(
        'access',
        JSON.stringify({
          mode: 'user',
          role: effective.role,
          permissions: effective.permissions,
          ...(user.isSuperAdmin ? { superAdmin: true } : {}),
        }),
      );

      const agents = MastraAgent.getLocalAgents({
        resourceId: organization.id,
        mastra,
        requestContext: requestContext as any,
      });

      // No service adapter: with an explicit agents map the runtime ignores it
      // because the Mastra agent owns its model.
      const runtime = new CopilotRuntime({
        agents: agents as any,
      });

      const copilotRuntimeHandler = copilotRuntimeNestEndpoint({
        endpoint: '/copilot/agent',
        runtime,
      });

      this._reflectCredentialedCors(req, res);
      return copilotRuntimeHandler(req, res);
    } catch (err) {
      this._mapAiError(err, 'agent');
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'AI configuration not available' });
      return;
    }
  }

  private _throwFailedOutcome(error: UiExecutionError): never {
    const statusCode = error.statusCode || HttpStatus.BAD_REQUEST;
    throw new HttpException(
      {
        statusCode,
        code: CONFIRMATION_OUTCOME_FAILED_CODE,
        message: error.message,
      },
      statusCode,
    );
  }

  private _describeExecutionFailure(err: unknown): UiExecutionError {
    if (err instanceof HttpException) {
      const status = err.getStatus();
      const response = err.getResponse() as any;
      const raw =
        typeof response === 'string'
          ? response
          : response?.message ?? response?.error ?? err.message;
      const message = Array.isArray(raw)
        ? raw.join(', ')
        : typeof raw === 'string' && raw
        ? raw
        : err.message || 'The approved action failed';
      return { statusCode: status, message };
    }
    return {
      statusCode: HttpStatus.BAD_REQUEST,
      message: (err as Error)?.message || 'The approved action failed',
    };
  }

  /**
   * Approve a browser-agent action parked by `CommsConfirmationGate` in UI mode.
   * The human click is the trust boundary: the unguessable confirmation id is
   * claimed one-shot (org/user-scoped) before the parked tool call is re-run
   * server-side, so a model-initiated call can never execute an outward or
   * destructive tool on its own.
   *
   * The claim persists an `executing` / `completed` / `failed` outcome under the
   * confirmation id; retries replay that outcome (including generated-artifact
   * result data and definitive errors) instead of returning 404 for a consumed
   * record. The optional X-Idempotency-Key is bound to the outcome so a
   * retry with a different key is refused rather than replaying.
   */
  @Post('/confirmations/:id')
  @RequirePermission('posts', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.MCP])
  @ApiHeader({
    name: 'x-idempotency-key',
    required: false,
    description:
      'Optional. A retry after an ambiguous failure should repeat the same key; the persisted outcome (result or definitive error) is replayed instead of executing the action twice.',
  })
  async confirmAgentAction(
    @GetOrgFromRequest() organization: Organization,
    @GetUserFromRequest() user: User,
    @Param('id') id: string,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    if (this._featureFlagsService.isDisabled('agent')) {
      throw new HttpException(
        { error: 'AI agent is disabled' },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (!/^[0-9a-f]{12}$/.test(id)) {
      throw new NotFoundException('Confirmation not found or expired');
    }

    // Resolve the approving member's CURRENT effective permissions before
    // consuming the one-shot record. The re-run must carry the same access
    // snapshot `/copilot/agent` would have given it (KAN-1159 #1617), otherwise
    // the per-tool RBAC guard denies every approval except super-admins.
    const effective = user.isSuperAdmin
      ? { role: 'super-admin', permissions: [] as string[] }
      : await this._rolesService.getEffectivePermissions(
          organization.id,
          user.id,
        );
    if (!effective) {
      throw new ForbiddenException('Not a member of this organization');
    }

    // A pending record can outlive a process restart, so make sure the wrapped
    // tool registry the gate re-invokes through is populated BEFORE consuming
    // the one-shot record.
    await this._mastraService.mastra();
    const claim = await this._confirmationGate.claimUiPending(
      id,
      organization.id,
      user.id,
      idempotencyKey,
    );
    if (claim.state === 'missing') {
      throw new NotFoundException('Confirmation not found or expired');
    }
    if (claim.state === 'conflict') {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: CONFIRMATION_IDEMPOTENCY_CONFLICT_CODE,
        message:
          'Confirmation was already used with a different idempotency key',
      });
    }
    if (claim.state === 'executing') {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: CONFIRMATION_EXECUTING_CODE,
        message: 'This action is already being processed. Please try again.',
      });
    }
    if (claim.state === 'completed') {
      return claim.result;
    }
    if (claim.state === 'failed') {
      this._throwFailedOutcome(claim.error);
    }
    const pending = claim.pending;

    const requestContext = new RequestContext<AgentRequestContext>();
    requestContext.set('organization', JSON.stringify(organization));
    requestContext.set('user', JSON.stringify({ id: user.id }));
    // The approval already happened. Re-run with `ui=false` so no tool can park
    // the call again; the identity/scope are still the approving user's.
    requestContext.set('ui', 'false');
    requestContext.set(
      'access',
      JSON.stringify({
        mode: 'user',
        confirmed: pending.confirmationId,
        role: effective.role,
        permissions: effective.permissions,
        ...(user.isSuperAdmin ? { superAdmin: true } : {}),
      }),
    );

    let result: any;
    try {
      result = (await this._confirmationGate.executeConfirmed(
        pending,
        requestContext,
      )) as any;
    } catch (err) {
      const failure = this._describeExecutionFailure(err);
      await this._confirmationGate.failUiPending(
        pending,
        failure,
        idempotencyKey,
      );
      this._throwFailedOutcome(failure);
    }

    // Tools return model-facing error objects for recoverable failures
    // (quota, validation, disconnected channel). Surface them as a real 4xx
    // so the approval card shows the reason instead of a success — and persist
    // that failure so an ambiguous retry replays the same response.
    if (result && typeof result === 'object') {
      const modelError =
        typeof result.errors === 'string'
          ? result.errors
          : typeof result.error === 'string'
          ? result.error
          : null;
      if (modelError !== null) {
        const failure: UiExecutionError = {
          statusCode: HttpStatus.BAD_REQUEST,
          message: modelError,
        };
        await this._confirmationGate.failUiPending(
          pending,
          failure,
          idempotencyKey,
        );
        this._throwFailedOutcome(failure);
      }
    }
    await this._confirmationGate.completeUiPending(
      pending,
      result,
      idempotencyKey,
    );
    return result;
  }

  @Get('/:thread/list')
  @CheckPolicies([AuthorizationActions.Create, Sections.MCP])
  async getMessagesList(
    @GetOrgFromRequest() organization: Organization,
    @Param('thread') threadId: string
  ): Promise<any> {
    if (this._featureFlagsService.isDisabled('agent')) {
      return { messages: [] };
    }
    const mastra = await this._mastraService.mastra();
    const memory = await mastra.getAgent('postmill').getMemory();
    // Distinguish "thread unknown to this org" (404) from a genuinely empty
    // history — otherwise the UI renders the new-chat welcome screen for a
    // conversation that is simply not visible to this org (cross-org link,
    // stale bookmark), which looks like data loss.
    // getThreadById's runtime honors resourceId (verified: wrong-org → null)
    // but the @mastra/memory 1.28 type stub only declares { threadId } — cast.
    const thread = await memory.getThreadById({
      threadId,
      resourceId: organization.id,
    } as { threadId: string });
    if (!thread) {
      throw new HttpException('Conversation not found', HttpStatus.NOT_FOUND);
    }
    try {
      return await memory.recall({
        resourceId: organization.id,
        threadId,
        // Default lastMessages only returns the tail — load a generous window so
        // reopened threads show real history, not just the last exchange.
        perPage: 100,
        page: 0,
      });
    } catch (err) {
      // Never swallow recall failures into an empty list (same welcome-screen
      // illusion) — log and surface a real error instead.
      Logger.error(
        `Failed to recall thread ${threadId}: ${(err as Error)?.message}`
      );
      throw new HttpException(
        'Failed to load conversation',
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Get('/list')
  @CheckPolicies([AuthorizationActions.Create, Sections.MCP])
  async getList(
    @GetOrgFromRequest() organization: Organization,
    @Query('perPage') perPage?: string
  ) {
    if (this._featureFlagsService.isDisabled('agent')) {
      return { threads: [] };
    }
    const mastra = await this._mastraService.mastra();
    const memory = await mastra.getAgent('postmill').getMemory();
    const list = await memory.listThreads({
      filter: { resourceId: organization.id },
      perPage: Number(perPage) || 50,
      page: 0,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    return {
      threads: list.threads.map((p) => ({
        id: p.id,
        title: p.title,
      })),
    };
  }
}
