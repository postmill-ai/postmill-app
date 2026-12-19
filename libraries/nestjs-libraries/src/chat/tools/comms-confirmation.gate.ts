import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { RedisService } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import {
  getAccess,
  parseOrg,
  parseUser,
  requireToolPermission,
} from '@postmill-ai/nestjs-libraries/chat/tools/tool.helpers';
import { summarizeToolCall } from '@postmill-ai/nestjs-libraries/chat/tools/comms-action-summary';

export type PendingAction = {
  confirmationId: string;
  toolId: string;
  args: unknown;
  orgId: string;
  userId: string;
  linkId: string;
  threadId: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
  /**
   * True when the tool prepared `args` for approval before they were
   * summarized/persisted (for example, the schedule tool applied its output
   * guardrails). Confirmed execution must not re-apply a non-idempotent
   * transformation to content the user already approved.
   */
  approvalPrepared?: boolean;
};

export type ParkedToolResult = {
  needsConfirmation: true;
  confirmationId: string;
  summary: string;
  instructions: string;
};

/**
 * Outcome of an approved browser-UI action, persisted under the confirmation
 * id so a retry (ambiguous timeout, provider error, double click) replays the
 * original result instead of hitting a consumed-and-deleted record (404).
 */
export type UiExecutionError = {
  statusCode: number;
  message: string;
};

export type UiOutcomeRecord = {
  confirmationId: string;
  orgId: string;
  userId: string;
  toolId: string;
  status: 'executing' | 'completed' | 'failed';
  idempotencyKey?: string;
  startedAt: number;
  finishedAt?: number;
  expiresAt: number;
  result?: unknown;
  error?: UiExecutionError;
};

export type UiPendingClaim =
  | { state: 'new'; pending: PendingAction }
  | { state: 'executing' }
  | { state: 'completed'; result: unknown }
  | { state: 'failed'; error: UiExecutionError }
  | { state: 'conflict' }
  | { state: 'missing' };

const PARKED_INSTRUCTIONS =
  'This action has NOT been executed. Do not call this tool again. Tell the user exactly what will happen (use the summary) and end your reply with: "Reply YES to confirm or NO to cancel."';

/**
 * Hard ceiling for a chat-app approval summary. CommsInboundService splits a
 * long approval across messages (the smallest supported chat limit is
 * Discord's 2,000 characters), but past this size the approval is no longer
 * practical to read in chat at all. Refuse it and point at the web app rather
 * than parking an action the user cannot inspect.
 */
export const COMMS_APPROVAL_MAX_CHARS = 12_000;

const UI_PARKED_INSTRUCTIONS =
  'This action has NOT been executed. It is waiting for the user to approve it in the confirmation card. Do not call the tool again and do not claim the action happened.';

/**
 * Tools that already return their own typed UI draft and approve through a
 * dedicated frontend card + REST route. They are the ONLY exceptions to the
 * browser-agent rule below; keeping them out of the generic gate avoids
 * double-confirming the same human click.
 *
 * Every other wrapped tool (all non-`readOnlyHint` tools) is parked. The gate is
 * fail-closed on purpose: a new write tool cannot ship with no human approval
 * just because someone forgot to add it here.
 */
export const UI_TYPED_DRAFT_TOOL_IDS = new Set([
  'commentReply',
  'mediaStudioGenerate',
]);

type WrappedExecute = (inputData: any, context: any) => Promise<any>;

export type ApprovalPreparation = {
  args: unknown;
  approvalPrepared: boolean;
};

type ApprovalPreparableTool = {
  prepareApprovalArgs?: (
    inputData: any,
    context: any,
  ) => Promise<ApprovalPreparation>;
};

/**
 * The human-approval gate for every non-UI agent surface, and the structural
 * backstop for the browser agent's outward/destructive tools.
 *
 * There are two no-card surfaces:
 *
 * - Browser UI (`ui === 'true'`, `access.mode === 'user'`): the model controls
 *   the tool args, so wording in the prompt is not an execution guard. Every
 *   wrapped tool except the typed-draft ids in `UI_TYPED_DRAFT_TOOL_IDS` is
 *   parked on its first call (Redis, 15 min, keyed by an unguessable
 *   confirmation id) and the tool returns a non-executing draft. The frontend
 *   confirmation card approves out-of-band via `POST /copilot/confirmations/:id`;
 *   only that endpoint carries the consumed pending action back into
 *   `executeConfirmed`. There is deliberately no model-settable bypass — the
 *   acting LLM cannot mint a confirmation id or reach the endpoint's
 *   org/user-scoped consume path.
 * - Chat apps (`access.mode === 'comms'`): there is no card at all, so every
 *   non-read-only tool is parked (Redis, 15 min, one per thread) and the model
 *   gets a summary to relay. The user's literal YES/NO is handled in code by
 *   CommsInboundService, which re-invokes the parked call through
 *   `executeConfirmed` with `access.confirmed` set.
 *
 * The wrapper sits OUTSIDE the tool firewall, so a parked call never executes
 * and a confirmed re-run still traverses the firewall and schema validation.
 * MCP/headless (never `ui`, never `comms`) pass through untouched under their
 * own scope contract.
 */
@Injectable()
export class CommsConfirmationGate {
  static readonly TTL_SECONDS = 15 * 60;
  /** While a confirmed action is running; short so a crashed worker never blocks retries forever. */
  static readonly UI_EXECUTING_TTL_SECONDS = 5 * 60;
  /** Completed/failed outcomes stay replayable across an ambiguous client retry. */
  static readonly UI_OUTCOME_TTL_SECONDS = 24 * 60 * 60;
  private readonly _logger = new Logger(CommsConfirmationGate.name);
  // toolId → fully wrapped execute (gate → firewall → Tool.execute), so a
  // confirmed run still goes through the firewall and schema validation.
  private readonly _registry = new Map<string, WrappedExecute>();

  constructor(private _redis: RedisService) {}

  static key(threadId: string): string {
    return `comms:pending:${threadId}`;
  }

  /** Redis key for a browser-UI parked action (unguessable confirmation id). */
  static uiKey(confirmationId: string): string {
    return `ui:pending:${confirmationId}`;
  }

  /** Redis key for a browser-UI confirmation's execution outcome (replay record). */
  static uiOutcomeKey(confirmationId: string): string {
    return `ui:confirmation:${confirmationId}`;
  }

  wrap<
    T extends {
      id?: string;
      mcp?: any;
      execute?: (...args: any[]) => any;
      prepareApprovalArgs?: (
        inputData: any,
        context: any,
      ) => Promise<ApprovalPreparation>;
    },
  >(name: string, tool: T): T {
    if (!tool || typeof tool.execute !== 'function') return tool;
    if (tool.mcp?.annotations?.readOnlyHint === true) return tool;

    const toolId = tool.id ?? name;
    const original = tool.execute.bind(tool) as WrappedExecute;
    const gated: WrappedExecute = async (inputData, context) => {
      const access = getAccess(context);
      const isUiSession =
        context?.requestContext?.get?.('ui') === 'true' &&
        access?.mode === 'user';

      if (access?.mode !== 'comms' && !isUiSession) {
        return original(inputData, context);
      }

      // Authorize the acting member against the tool's REST-equivalent
      // resource/action before parking the call, and again on the confirmed
      // run below (the tool's own guard). A YES/Approve can never override a denial.
      requireToolPermission(context, name, inputData);

      // Browser/agent-UI session: fail closed. Only tools that own a typed
      // frontend draft (comment reply, paid media) keep their existing path;
      // every other wrapped tool is parked, including future write tools.
      if (isUiSession) {
        if (UI_TYPED_DRAFT_TOOL_IDS.has(toolId)) {
          return original(inputData, context);
        }

        // A consumed confirmation id carried back by the approve endpoint
        // cannot execute here: the endpoint clears `ui` on the re-run context,
        // so this branch is never reached by a confirmed action. Reaching it
        // again means a fresh, model-initiated call — always park it.
        const confirmationId = randomBytes(6).toString('hex');
        // Prepare the exact payload that confirmation will run (for schedule
        // posts this applies output guardrails) BEFORE summarizing/persisting
        // it, so the card cannot show text different from what gets published.
        const prepared = await this._prepareArgsForApproval(tool, inputData, context);
        // Full, untruncated summary: the browser card is the human's only view
        // of what will run, so it must not hide a long post body's tail.
        const summary = summarizeToolCall(toolId, prepared.args);
        const now = Date.now();
        const action: PendingAction = {
          confirmationId,
          toolId,
          args: prepared.args,
          orgId: parseOrg(context).id,
          userId: parseUser(context).id,
          linkId: '',
          threadId: '',
          summary,
          createdAt: now,
          expiresAt: now + CommsConfirmationGate.TTL_SECONDS * 1000,
          approvalPrepared: prepared.approvalPrepared,
        };
        await this._redis.set(
          CommsConfirmationGate.uiKey(confirmationId),
          JSON.stringify(action),
          CommsConfirmationGate.TTL_SECONDS,
        );
        this._logger.log(`${toolId}: parked for UI approval (id=${confirmationId})`);
        return {
          needsConfirmation: true,
          confirmationId,
          summary,
          // The non-executing draft the acceptance criteria require. The args
          // are informational for the card; only the server-held record is
          // authoritative for execution.
          draft: { toolId, args: prepared.args },
          instructions: UI_PARKED_INSTRUCTIONS,
        };
      }

      const threadId = context?.requestContext?.get?.('thread');
      if (!threadId) {
        // Fail closed: never run an outward tool in comms without a thread to
        // park against.
        this._logger.warn(`${toolId}: comms call without a thread in context — refused`);
        return { error: 'Confirmation gate: no thread in context' };
      }

      // The confirmed run: CommsInboundService has already consumed the Redis
      // record (so an Inngest retry can't run it twice) and executeConfirmed
      // carries the parked action in the call context. Both the access id
      // and the in-context action must agree — a model-initiated call never
      // has either.
      const confirmedAction = context?.confirmedAction as PendingAction | undefined;
      if (
        access.confirmed &&
        confirmedAction &&
        confirmedAction.confirmationId === access.confirmed &&
        confirmedAction.toolId === toolId
      ) {
        return original(inputData, context);
      }

      let prepared: ApprovalPreparation;
      try {
        prepared = await this._prepareArgsForApproval(tool, inputData, context);
      } catch (error) {
        // A refused replacement must not leave an older parked action live: a
        // later YES would execute the previous action instead of the one the
        // user was told failed.
        await this.clearPending(threadId);
        throw error;
      }
      const pending = await this.getPending(threadId);

      // Same tool + same args as the parked action (the model retried) keeps
      // the id; anything else replaces the parked action for this thread.
      const sameCall =
        pending &&
        pending.toolId === toolId &&
        JSON.stringify(pending.args) === JSON.stringify(prepared.args);
      const confirmationId = sameCall
        ? pending!.confirmationId
        : randomBytes(6).toString('hex');
      // The chat app is the human's only view of what YES will publish, so it
      // gets the same full summary as the browser card (no 140-character cut).
      // CommsInboundService splits it across messages when the provider's
      // limit requires it; past the hard ceiling, refuse rather than park an
      // action the user cannot inspect.
      const summary = summarizeToolCall(toolId, prepared.args);
      if (summary.length > COMMS_APPROVAL_MAX_CHARS) {
        // Drop any older parked action too: the model has moved on to a
        // different call, and a stale YES must not run the previous one.
        await this.clearPending(threadId);
        this._logger.warn(
          `${toolId}: comms summary too long to approve in chat (thread=${threadId}, chars=${summary.length})`,
        );
        return {
          error:
            `This action is too large to show in full in chat (${summary.length} characters). ` +
            'Nothing was parked or executed. Tell the user to make the change in the Postmill web app instead.',
        };
      }
      const now = Date.now();
      const action: PendingAction = {
        confirmationId,
        toolId,
        args: prepared.args,
        orgId: parseOrg(context).id,
        userId: parseUser(context).id,
        linkId: context?.requestContext?.get?.('linkId') ?? '',
        threadId,
        summary,
        createdAt: now,
        expiresAt: now + CommsConfirmationGate.TTL_SECONDS * 1000,
        approvalPrepared: prepared.approvalPrepared,
      };
      await this._redis.set(
        CommsConfirmationGate.key(threadId),
        JSON.stringify(action),
        CommsConfirmationGate.TTL_SECONDS,
      );
      this._logger.log(`${toolId}: parked for confirmation (thread=${threadId}, id=${confirmationId})`);
      const result: ParkedToolResult = {
        needsConfirmation: true,
        confirmationId,
        summary,
        instructions: PARKED_INSTRUCTIONS,
      };
      return result;
    };

    const wrapped = { ...tool, execute: gated } as T;
    this._registry.set(toolId, gated);
    return wrapped;
  }

  private async _prepareArgsForApproval(
    tool: ApprovalPreparableTool,
    inputData: any,
    context: any,
  ): Promise<ApprovalPreparation> {
    if (typeof tool.prepareApprovalArgs !== 'function') {
      return { args: inputData, approvalPrepared: false };
    }
    const prepared = await tool.prepareApprovalArgs(inputData, context);
    return {
      args: prepared.args,
      approvalPrepared: prepared.approvalPrepared === true,
    };
  }

  async getPending(threadId: string): Promise<PendingAction | null> {
    const raw = await this._redis.get(CommsConfirmationGate.key(threadId));
    if (!raw) return null;
    let action: PendingAction;
    try {
      action = JSON.parse(String(raw)) as PendingAction;
    } catch {
      await this.clearPending(threadId);
      return null;
    }
    // The in-memory Redis fallback ignores TTLs; enforce expiry here too.
    if (!action?.expiresAt || action.expiresAt <= Date.now()) {
      await this.clearPending(threadId);
      return null;
    }
    return action;
  }

  async clearPending(threadId: string): Promise<void> {
    await this._redis.del(CommsConfirmationGate.key(threadId));
  }

  private parseUiPending(raw: string): PendingAction | null {
    try {
      const action = JSON.parse(raw) as PendingAction;
      if (!action?.expiresAt || action.expiresAt <= Date.now()) return null;
      return action;
    } catch {
      return null;
    }
  }

  /**
   * Read a UI-parked action by its confirmation id, enforcing the in-memory
   * Redis fallback's missing TTL. A missing/expired/malformed record is absent.
   */
  async getUiPending(confirmationId: string): Promise<PendingAction | null> {
    const key = CommsConfirmationGate.uiKey(confirmationId);
    const raw = await this._redis.get(key);
    if (!raw) return null;
    const rawString = String(raw);
    const action = this.parseUiPending(rawString);
    if (!action) {
      await this._redis.compareAndDelete(key, rawString);
      return null;
    }
    return action;
  }

  private parseUiOutcome(raw: string): UiOutcomeRecord | null {
    try {
      const record = JSON.parse(raw) as UiOutcomeRecord;
      if (
        !record ||
        !record.expiresAt ||
        record.expiresAt <= Date.now() ||
        !['executing', 'completed', 'failed'].includes(record.status)
      ) {
        return null;
      }
      return record;
    } catch {
      return null;
    }
  }

  /**
   * Read a confirmation's persisted outcome for the owning org/user. Returns
   * null when absent/expired/malformed or owned by someone else (never leak a
   * result across identities). A key mismatch on the optional idempotency key
   * is surfaced as a conflict instead of replaying another caller's outcome.
   */
  private async readUiOutcome(
    confirmationId: string,
    orgId: string,
    userId: string,
    idempotencyKey?: string,
  ): Promise<UiPendingClaim | null> {
    const key = CommsConfirmationGate.uiOutcomeKey(confirmationId);
    const raw = await this._redis.get(key);
    if (!raw) return null;
    const rawString = String(raw);
    const record = this.parseUiOutcome(rawString);
    if (!record) {
      await this._redis.compareAndDelete(key, rawString);
      return null;
    }
    if (record.orgId !== orgId || record.userId !== userId) {
      return null;
    }
    if (
      idempotencyKey &&
      record.idempotencyKey &&
      record.idempotencyKey !== idempotencyKey
    ) {
      return { state: 'conflict' };
    }
    if (record.status === 'executing') return { state: 'executing' };
    if (record.status === 'completed') {
      return { state: 'completed', result: record.result };
    }
    return {
      state: 'failed',
      error: record.error ?? {
        statusCode: 400,
        message: 'The approved action failed',
      },
    };
  }

  /**
   * Atomically claim a UI-parked action for execution. Only the owning
   * org/user can claim it. Claiming writes a confirmation-scoped `executing`
   * outcome with SET NX BEFORE the parked record is removed, so a concurrent
   * or retried approval sees `executing`/`completed`/`failed` instead of a
   * 404, and the mutation can never run twice. On real Redis and on the
   * in-process MockRedis fallback alike, exactly one caller wins `new`.
   */
  async claimUiPending(
    confirmationId: string,
    orgId: string,
    userId: string,
    idempotencyKey?: string,
  ): Promise<UiPendingClaim> {
    const normalizedKey = idempotencyKey?.trim() || undefined;

    // Prefer a persisted outcome: a successful call whose response was lost
    // must replay even though its parked record is already gone.
    const existing = await this.readUiOutcome(
      confirmationId,
      orgId,
      userId,
      normalizedKey,
    );
    if (existing) return existing;

    const key = CommsConfirmationGate.uiKey(confirmationId);
    const raw = await this._redis.get(key);
    if (!raw) {
      // A concurrent claimant may have transitioned between the two reads.
      const raced = await this.readUiOutcome(
        confirmationId,
        orgId,
        userId,
        normalizedKey,
      );
      return raced ?? { state: 'missing' };
    }
    const rawString = String(raw);
    const action = this.parseUiPending(rawString);
    if (!action) {
      await this._redis.compareAndDelete(key, rawString);
      return { state: 'missing' };
    }
    if (action.orgId !== orgId || action.userId !== userId) {
      return { state: 'missing' };
    }

    const now = Date.now();
    // The executing outcome must never expire before the parked record it
    // shadows: if deleting the parked record fails, an expired outcome would
    // let a retry re-claim and execute the same action twice.
    const executingTtl = Math.max(
      CommsConfirmationGate.UI_EXECUTING_TTL_SECONDS,
      Math.ceil((action.expiresAt - now) / 1000),
    );
    const outcomeKey = CommsConfirmationGate.uiOutcomeKey(confirmationId);
    const executing: UiOutcomeRecord = {
      confirmationId,
      orgId,
      userId,
      toolId: action.toolId,
      status: 'executing',
      ...(normalizedKey ? { idempotencyKey: normalizedKey } : {}),
      startedAt: now,
      expiresAt: now + executingTtl * 1000,
    };
    const claimed = await this._redis.setIfAbsent(
      outcomeKey,
      JSON.stringify(executing),
      executingTtl,
    );
    if (!claimed) {
      const raced = await this.readUiOutcome(
        confirmationId,
        orgId,
        userId,
        normalizedKey,
      );
      return raced ?? { state: 'missing' };
    }

    // The executing outcome is visible now; removing the parked record cannot
    // open a 404 window for retries because they read the outcome first.
    await this._redis.compareAndDelete(key, rawString);
    return { state: 'new', pending: action };
  }

  /**
   * Compatibility wrapper for callers that only need the one-shot action and
   * do not replay outcomes. A retry after the claim returns null.
   */
  async consumeUiPending(
    confirmationId: string,
    orgId: string,
    userId: string,
  ): Promise<PendingAction | null> {
    const claim = await this.claimUiPending(confirmationId, orgId, userId);
    return claim.state === 'new' ? claim.pending : null;
  }

  private async persistUiOutcome(
    pending: PendingAction,
    outcome:
      | { status: 'completed'; result: unknown }
      | { status: 'failed'; error: UiExecutionError },
    idempotencyKey?: string,
  ): Promise<void> {
    const key = CommsConfirmationGate.uiOutcomeKey(pending.confirmationId);
    const normalizedKey = idempotencyKey?.trim() || undefined;
    const now = Date.now();
    const record: UiOutcomeRecord = {
      confirmationId: pending.confirmationId,
      orgId: pending.orgId,
      userId: pending.userId,
      toolId: pending.toolId,
      status: outcome.status,
      ...(normalizedKey ? { idempotencyKey: normalizedKey } : {}),
      startedAt: now,
      finishedAt: now,
      expiresAt: now + CommsConfirmationGate.UI_OUTCOME_TTL_SECONDS * 1000,
      ...(outcome.status === 'completed'
        ? { result: outcome.result }
        : { error: outcome.error }),
    };
    try {
      await this._redis.set(
        key,
        JSON.stringify(record),
        CommsConfirmationGate.UI_OUTCOME_TTL_SECONDS,
      );
    } catch (err) {
      // The mutation already ran; failing to persist the replay record must
      // not turn a success into an error. Log and let the response through.
      this._logger.warn(
        `UI confirmation ${pending.confirmationId}: failed to persist ${outcome.status} outcome: ${(err as Error)?.message}`,
      );
    }
  }

  async completeUiPending(
    pending: PendingAction,
    result: unknown,
    idempotencyKey?: string,
  ): Promise<void> {
    await this.persistUiOutcome(
      pending,
      { status: 'completed', result },
      idempotencyKey,
    );
  }

  async failUiPending(
    pending: PendingAction,
    error: UiExecutionError,
    idempotencyKey?: string,
  ): Promise<void> {
    await this.persistUiOutcome(pending, { status: 'failed', error }, idempotencyKey);
  }

  /** Re-invoke a parked call through the full wrapped chain (gate → firewall → tool). */
  async executeConfirmed(pending: PendingAction, requestContext: unknown): Promise<unknown> {
    const execute = this._registry.get(pending.toolId);
    if (!execute) {
      throw new Error(`Confirmation gate: tool '${pending.toolId}' not registered`);
    }
    return execute(pending.args, { requestContext, confirmedAction: pending });
  }
}
