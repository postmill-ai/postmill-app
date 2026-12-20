import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { postPublishEvent } from '@postmill-ai/nestjs-libraries/inngest/inngest.types';
import {
  PostActivity,
  NO_ACTIVE_PLAN_MESSAGE,
} from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import {
  RefreshTokenError,
  BadBodyError,
} from '@postmill-ai/nestjs-libraries/inngest/errors';
import { providerModules } from '@postmill-ai/backend/providers.generated';
import {
  redactError,
  SOCIAL_POST_STATUS_OUTCOME_UNKNOWN,
  SocialProvider,
  SocialPostPartialError,
  splitReleaseIds,
} from '@postmill-ai/provider-kernel';
import {
  formatReleaseUrlsWithDestinations,
  splitReleaseUrls,
} from '@postmill-ai/helpers/utils/release.urls';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { capitalize, sortBy } from 'lodash';

const MAX_RETRIES = 5;

const OUTCOME_UNKNOWN_REVIEW_MESSAGE =
  'Publish outcome unknown: the provider accepted the post without returning a post id. Verify the channel before rescheduling.';

// Internal settings key holding the resumable state of a scheduled comment
// fan-out that already wrote to some targets before a later target failed.
const PARTIAL_COMMENT_RETRY_KEY = '__postmillPartialCommentRetry';

type PartialCommentRetryState = {
  pendingPostId: string;
  pendingLastCommentId?: string;
  completedPostId: string;
  completedReleaseURL: string;
  completedCount: number;
  totalTargets: number;
};

const parseSettingsObject = (value: unknown): Record<string, any> => {
  if (!value) {
    return {};
  }
  if (typeof value === 'object') {
    return { ...(value as Record<string, any>) };
  }
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
};

const readPartialCommentRetry = (
  post: any
): PartialCommentRetryState | undefined => {
  const settings = parseSettingsObject(post?.settings);
  const state = settings?.[PARTIAL_COMMENT_RETRY_KEY];
  return state && typeof state === 'object'
    ? (state as PartialCommentRetryState)
    : undefined;
};

const partialResponsesFromError = (
  err: any
): { responses: any[]; totalTargets?: number } | undefined => {
  const responses = err?.responses ?? err?.results ?? err?.partialResults;
  if (!Array.isArray(responses) || !responses.length) {
    return undefined;
  }
  return {
    responses,
    totalTargets:
      typeof err?.totalTargets === 'number' ? err.totalTargets : undefined,
  };
};

// A partial fan-out failure is caught INSIDE the Inngest step closure and
// returned as serializable step data. If it were thrown out of step.run,
// Inngest would treat it as a retriable StepError (retrying the provider
// fan-out and duplicating the successful targets) and would strip the custom
// responses/totalTargets fields before the handler catch sees it. The handler
// reconstructs this local error from the returned step data instead.
class PartialCommentStepError extends Error {
  readonly retryable = false;

  constructor(
    public readonly responses: any[],
    public readonly totalTargets: number | undefined,
    public readonly status: number | undefined,
    message: string
  ) {
    super(message);
    this.name = 'SocialPostPartialError';
  }
}

const isPartialCommentError = (
  err: any
): err is SocialPostPartialError & { responses: any[] } =>
  err instanceof SocialPostPartialError ||
  err?.name === 'SocialPostPartialError';

const releaseIdList = (value: unknown): string[] =>
  value ? splitReleaseIds(String(value)) : [];

/**
 * The stable publish time for the current occurrence, as an ISO string.
 * Repeat occurrences reuse the same Post row but must sign a new Nostr event,
 * so the timestamp comes from the occurrence cursor (event data or the
 * memoized get-post step) — never from the immutable row's publishDate.
 */
const toIsoString = (value: unknown): string | undefined => {
  if (!value) {
    return undefined;
  }
  const date = new Date(value as string | number | Date);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/**
 * A provider can answer HTTP 200 yet reject the publication (e.g. Kick/Twitch
 * chat set `is_sent: false`). Never let a failed response reach `updatePost` or
 * the root published notification — fail the step instead so the post is marked
 * ERROR and the failure is surfaced.
 */
const assertPublishResponsesAccepted = (
  responses: any[] | undefined | null,
  providerIdentifier: string
) => {
  const rejected = (responses || []).find((response) => {
    const status = String(response?.status || '').toLowerCase();
    return status === 'error' || status === 'failed';
  });

  if (rejected) {
    throw new BadBodyError(
      providerIdentifier,
      '{}',
      '',
      rejected.error ||
        `Provider ${providerIdentifier || 'unknown'} did not publish the post (status: ${rejected.status})`
    );
  }

  return responses;
};

/**
 * A provider response is only a success if it carries a platform post id.
 * Without one we cannot build a release URL, and persisting PUBLISHED would
 * tell the user a post went live when the platform never confirmed it (see
 * KAN-1219 — Nostr returned an empty id when every relay rejected the event).
 */
const assertPlatformPostId = (
  providerIdentifier: string,
  result: { postId?: unknown } | undefined
) => {
  const postId =
    result?.postId === undefined || result?.postId === null
      ? ''
      : String(result.postId).trim();
  if (!postId) {
    throw new Error(
      `${providerIdentifier} reported a successful publish without a platform post id`
    );
  }
};

// Minimal runtime context for the metadata-only bridge used to derive task
// queues. The bridge only exposes `identifier`/`maxConcurrentJob` getters here,
// so a stub context is sufficient.
const taskQueueContext = {
  credentials: {},
  encryption: { encrypt: () => '', decrypt: () => '' },
  fetch: async () => new Response(),
  logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  telemetry: { recordCall: () => {} },
} as any;

/**
 * Temporal enforced a per-provider task queue with `maxConcurrentTaskExecutions`.
 * Inngest's `concurrency.limit` is static per function definition, so we generate
 * one function per unique task-queue (provider base identifier) and use the most
 * conservative `maxConcurrentJob` when multiple provider variants share a queue
 * (e.g. `instagram` and `instagram-standalone` both map to `instagram`).
 *
 * Sourced from the generated provider modules (the same single source of truth
 * the ProviderKernel registers from) — the kernel itself isn't populated until
 * app bootstrap, after Inngest functions are built, so we resolve the metadata
 * bridge directly from each module's `create()` rather than through the kernel.
 */
const taskQueueLimits = providerModules.reduce((acc, mod) => {
  if (mod.manifest.domain !== 'social') {
    return acc;
  }
  const capability = mod.create(taskQueueContext) as SocialProvider | undefined;
  if (!capability) {
    return acc;
  }
  const base = capability.identifier.split('-')[0].toLowerCase();
  const limit = capability.maxConcurrentJob ?? 1;
  const existing = acc.get(base);
  if (existing === undefined || limit < existing) {
    acc.set(base, limit);
  }
  return acc;
}, new Map<string, number>());

const runPostPublish = (postActivity: PostActivity) =>
  async ({ step, event, runId, logger = console }: any) => {
    const {
      postId,
      organizationId,
      taskQueue,
      maxConcurrentJob,
      postNow = false,
      repeat = false,
      scheduledAt,
      occurrenceDate,
      repeatGeneration,
    } = event.data;
    const startTime = new Date();
    const isPaused = (checkpoint: string) =>
      step.run(`check-pause-${checkpoint}`, () =>
        postActivity.isOrganizationPaused(organizationId)
      );
    const waitForResume = async (checkpoint: string) => {
      if (!(await isPaused(checkpoint))) {
        return false;
      }
      await step.waitForEvent(`wait-for-resume-${checkpoint}`, {
        event: 'post/resume',
        if: 'async.data.organizationId == event.data.organizationId',
        timeout: '365d',
      });
      return isPaused(`after-resume-${checkpoint}`);
    };

    const firstPost = await step.run('get-post', () =>
      postActivity.getPost(organizationId, postId)
    );

    if (!firstPost) {
      await step.run('mark-error-no-post', () =>
        postActivity.changeState(postId, 'ERROR', organizationId, 'No Post')
      );
      return;
    }

    if (
      !(firstPost as any).publishDate ||
      !(firstPost as any).integrationId ||
      !(firstPost as any).integration
    ) {
      return;
    }

    if (!postNow && (firstPost as any).state !== 'QUEUE') {
      // 4.4c — a duplicate/stale event on an already-PUBLISHED post is a no-op;
      // never flip a live post back to ERROR. PUBLISHING is also a no-op: that
      // row is already owned by an in-flight run (KAN-442 — a resume redispatch
      // can race the original run's claim). Only DRAFT is unexpected here.
      if (
        (firstPost as any).state === 'PUBLISHED' ||
        (firstPost as any).state === 'PUBLISHING'
      ) {
        return;
      }
      await step.run('mark-error-already-posted', () =>
        postActivity.changeState(
          (firstPost as any).id,
          'ERROR',
          organizationId,
          'Already posted',
          [firstPost]
        )
      );
      return;
    }

    // KAN-2707: a workspace with no live plan must fail the scheduled post with
    // an actionable error rather than the generic "No Post" produced when the
    // fetch helpers used to hide the post. Checked after the stale-event no-op
    // so a duplicate event cannot flip an already-published post to ERROR.
    const hasActivePlan = await step.run('check-active-plan', () =>
      postActivity.hasActivePublishingPlan(organizationId)
    );
    if (!hasActivePlan) {
      await step.run('mark-error-no-active-plan', () =>
        postActivity.changeState(
          postId,
          'ERROR',
          organizationId,
          NO_ACTIVE_PLAN_MESSAGE
        )
      );
      return;
    }

    if (!postNow) {
      const publishDate = dayjs((firstPost as any).publishDate);
      const sleepMs = publishDate.isBefore(dayjs())
        ? 0
        : publishDate.diff(dayjs(), 'millisecond');
      await step.sleep('wait-until-publish-date', sleepMs);
    }

    if (repeat && scheduledAt) {
      const scheduledDate = dayjs(scheduledAt);
      const sleepMs = scheduledDate.isBefore(dayjs())
        ? 0
        : scheduledDate.diff(dayjs(), 'millisecond');
      await step.sleep('wait-resume-repeat-date', sleepMs);
    }

    if (await isPaused('before-claim')) {
      return;
    }

    let currentOccurrenceDate =
      occurrenceDate || (firstPost as any).publishDate;
    let currentOccurrenceIso = toIsoString(currentOccurrenceDate);
    const currentRepeatGeneration =
      repeatGeneration ?? (firstPost as any).repeatGeneration ?? 0;
    // Repeat occurrences claim their generation up front (their state stays
    // PUBLISHED). Normal/retried publishes claim inside the item loop right
    // before the provider attempt: a retried thread child can wait up to a day
    // on its configured comment delay or organization-pause resume, and
    // claiming it before that wait would leave a live run looking like an
    // abandoned child to the stale sweep (KAN-2776, KAN-2774).
    if (repeat) {
      const claimed = await step.run('claim-publish', () =>
        postActivity.claimForRepeat(
          postId,
          organizationId,
          currentRepeatGeneration,
          new Date(currentOccurrenceDate)
        )
      );
      if (!claimed) {
        return;
      }
    }

    const postsListBefore = await step.run('get-posts-list', () =>
      postActivity.getPostsList(organizationId, postId)
    );
    const [post] = postsListBefore;

    if (!post) {
      await step.run('mark-error-no-post-list', () =>
        postActivity.changeState(postId, 'ERROR', organizationId, 'No Post')
      );
      return;
    }

    // A retried thread follow-up event targets the failed child (postId !==
    // root). Channel-level failures must be scoped to that child so the live
    // root stays PUBLISHED and the child's PUBLISHING claim is released.
    const retriedChild =
      !repeat && postId !== postsListBefore[0].id
        ? postsListBefore.find((candidate: any) => candidate.id === postId)
        : undefined;
    const channelTarget = retriedChild ?? postsListBefore[0];

    if (post.integration?.refreshNeeded) {
      await step.run('notify-refresh-needed', () =>
        postActivity.notifyChannelError(
          post.organizationId,
          post?.integration?.name ?? '',
          post.integration?.providerIdentifier ?? '',
          'refresh',
          channelTarget.id
        )
      );
      await step.run('mark-error-refresh-needed', () =>
        postActivity.changeState(
          channelTarget.id,
          'ERROR',
          organizationId,
          'Refresh channel needed',
          retriedChild ? [retriedChild] : postsListBefore
        )
      );
      return;
    }

    if (post.integration?.disabled) {
      await step.run('notify-disabled', () =>
        postActivity.notifyChannelError(
          post.organizationId,
          post?.integration?.name ?? '',
          post.integration?.providerIdentifier ?? '',
          'disabled',
          channelTarget.id
        )
      );
      await step.run('mark-error-disabled', () =>
        postActivity.changeState(
          channelTarget.id,
          'ERROR',
          organizationId,
          'Channel disabled',
          retriedChild ? [retriedChild] : postsListBefore
        )
      );
      return;
    }

    // A child retry derives its occurrence identity from the root row, not the
    // child's fresh retry publishDate.
    if (retriedChild) {
      currentOccurrenceDate =
        postsListBefore[0].publishDate ?? currentOccurrenceDate;
      currentOccurrenceIso =
        toIsoString(currentOccurrenceDate) ?? currentOccurrenceIso;
    }

    const toComment: boolean =
      postsListBefore.length === 1
        ? false
        : await step.run('is-commentable', () =>
            postActivity.isCommentable(post.integration)
          );

    const postsList = toComment ? postsListBefore : [postsListBefore[0]];
    const postsResults: any[] = [];

    // A retried thread follow-up starts from the failed child row (the event's
    // postId). Seed the already-published ancestors' release ids so the resumed
    // child can comment under the same root post / previous comment, and start
    // the loop at the failed row instead of republishing the root.
    const resumeIndex = retriedChild
      ? postsList.findIndex((candidate: any) => candidate.id === postId)
      : -1;
    const isResumedChildRetry = !!retriedChild && resumeIndex > 0;
    if (resumeIndex > 0) {
      for (let j = 0; j < resumeIndex; j++) {
        const parent = postsList[j];
        if (!parent?.releaseId) {
          await step.run('mark-error-missing-parent-release', () =>
            postActivity.changeState(
              postsList[resumeIndex].id,
              'ERROR',
              organizationId,
              'Cannot retry comment without the parent post id',
              [postsList[resumeIndex]]
            )
          );
          return;
        }
        postsResults.push({
          id: parent.id,
          postId: parent.releaseId,
          releaseURL: parent.releaseURL || '',
          status: 'published',
        });
      }
    }
    const startIndex = resumeIndex > 0 ? resumeIndex : 0;

    postItems: for (let i = startIndex; i < postsList.length; i++) {
      const before = postsResults.length;
      const existingRetryState = readPartialCommentRetry(postsList[i]);
      let attemptedPostId = postsResults[0]?.postId;
      let attemptedLastCommentId =
        postsResults.length === 1 ? undefined : postsResults[i - 1]?.postId;
      if (existingRetryState) {
        attemptedPostId = existingRetryState.pendingPostId;
        attemptedLastCommentId = existingRetryState.pendingLastCommentId;
      }
      // True only when this run actually won the QUEUE->PUBLISHING claim for
      // postsList[i]. A row that was already PUBLISHED (a retried recurring
      // occurrence reposting an earlier occurrence's thread children) or a
      // repeat occurrence (which stays PUBLISHED) is intentionally not claimed
      // here, so its zero-row attempt stamp is not a lost claim.
      let claimedThisRun = false;

      if (i > 0) {
        if (postsList[i].delay) {
          await step.sleep(
            'wait-comment-delay',
            60000 * Math.min(1440, Math.max(0, Number(postsList[i].delay ?? 0)))
          );
        }

        if (await waitForResume(`comment-${i}`)) {
          return;
        }
      }

      // Claim immediately before the provider attempt. For a retried thread
      // child this happens after the comment-delay/resume wait above, so a
      // live run is never left claimed-but-unattempted while it sleeps
      // (KAN-2776); a genuinely dead run that claimed here and never stamped
      // the attempt is still flagged ERROR by recoverStalePublishing.
      if (isResumedChildRetry && i === resumeIndex) {
        const childClaimed = await step.run('claim-publish', () =>
          postActivity.claimForPublish(postsList[i].id, organizationId, runId)
        );
        if (!childClaimed) {
          return;
        }
        claimedThisRun = true;
      } else if (i === 0 && !repeat) {
        const claimed = await step.run('claim-publish', () =>
          postActivity.claimForPublish(postsList[i].id, organizationId, runId)
        );
        if (!claimed) {
          return;
        }
        claimedThisRun = true;
      } else if (i > 0 && !repeat) {
        // KAN-2773: every other follow-up child (including the trailing
        // children after a resumed thread retry) must claim itself right
        // before its provider call, so a crash after the call leaves it
        // PUBLISHING for stale recovery instead of an unreachable QUEUE. A
        // memoized step keeps the claim idempotent across Inngest retries.
        // KAN-2817: this child-specific claim accepts QUEUE, DRAFT and ERROR
        // (a draft thread scheduled only moves its root to QUEUE; a failed
        // thread's children are flagged ERROR), while a PUBLISHING child owned
        // by another run still yields zero and breaks the loop. Repeat
        // occurrences keep their existing root-only claim/repost behaviour. A
        // child that is already PUBLISHED (retried recurring occurrence)
        // legitimately yields a zero-row claim and is reposted.
        const childClaimed = await step.run(`claim-comment-child-${i}`, () =>
          postActivity.claimChildForPublish(
            postsList[i].id,
            organizationId,
            runId
          )
        );
        if (!childClaimed && postsList[i].state !== 'PUBLISHED') {
          break postItems;
        }
        claimedThisRun = !!childClaimed;
      }

      // Publish only. Once this succeeds the provider has accepted the post, so
      // a later bookkeeping failure must never be reported as a publish failure
      // (KAN-938). `update-post` and `notify-published` live outside this try.
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        let handlingOutcomeUnknown = false;
        try {
          let publishResult: any[] | undefined;
          if (i === 0) {
            // KAN-948: stamp the attempt immediately before the provider call,
            // inside the existing step id so in-flight runs replay their memo.
            // A run that dies before this point never reached the provider and
            // is safe for stale recovery to re-queue.
            const result = await step.run('post-social', async () => {
              const stamped = await postActivity.markPublishAttempt(
                postsList[i].id,
                organizationId
              );
              // Only a row this run actually claimed QUEUE->PUBLISHING can
              // lose that claim. Repeat occurrences and already-PUBLISHED
              // thread children on a retried recurring occurrence legitimately
              // match zero rows, so they are never gated on the stamp.
              if (claimedThisRun && !stamped) {
                // Stale recovery requeued the row before this live run reached
                // the provider. Do not publish against a lost claim.
                return [];
              }
              return postActivity.postSocial(
                post.integration as Integration,
                [postsList[i]],
                currentOccurrenceIso
              );
            });
            // Empty result = the post was deleted after the claim (or the claim
            // was lost before the provider call); end the run quietly (no
            // update-post, no ERROR state, no failure notification).
            if (!result?.length) {
              return;
            }
            assertPublishResponsesAccepted(
              result,
              post.integration?.providerIdentifier ?? ''
            );
            publishResult = result;
          } else {
            const commentStep = await step.run(
              'post-comment',
              async (): Promise<any> => {
                // KAN-2756 / KAN-2773: stamp the attempt for every child whose
                // provider call may execute, immediately before that call. A
                // retried child is claimed PUBLISHING by this run, and every
                // follow-up child claims itself just above; keeping the stamp
                // inside the existing step id lets in-flight runs replay their
                // memo instead of re-stamping. A run that dies before this
                // point never reached the provider and is safe to re-queue;
                // one that dies after is flagged ERROR by stale recovery for
                // review, not reset to a QUEUE the finder never re-dispatches.
                const stamped = await postActivity.markPublishAttempt(
                  postsList[i].id,
                  organizationId
                );
                // KAN-2774: if this run won the row's claim and stale recovery
                // has since moved it out of PUBLISHING before the provider
                // call, skip the provider rather than publishing against a lost
                // claim. Repeat occurrences and already-PUBLISHED thread
                // children of a retried recurring occurrence were not claimed
                // by this run, so their zero-row stamp is expected.
                if (claimedThisRun && !stamped) {
                  return { ok: true as const, responses: [] as any[] };
                }
                try {
                  return {
                    ok: true as const,
                    responses: await postActivity.postComment(
                      attemptedPostId,
                      attemptedLastCommentId,
                      post.integration,
                      [postsList[i]],
                      currentOccurrenceIso
                    ),
                  };
                } catch (err) {
                  if (!isPartialCommentError(err)) {
                    throw err;
                  }
                  // Return the partial successes as normal serializable step
                  // data: throwing here would let Inngest retry the provider
                  // fan-out and strip these fields from the surfaced error.
                  return {
                    ok: false as const,
                    responses: Array.isArray(err.responses)
                      ? err.responses
                      : [],
                    totalTargets:
                      typeof err.totalTargets === 'number'
                        ? err.totalTargets
                        : undefined,
                    status:
                      typeof err.status === 'number' ? err.status : undefined,
                    message: err.message
                      ? redactError(err.message, 500)
                      : 'Partial comment failure',
                  };
                }
              }
            );
            // In-flight runs that memoized the pre-partial-result step output
            // replay the legacy bare PostResponse[] array here. Normalize it to
            // the new success shape so those runs don't mark a successfully
            // commented child ERROR (which would duplicate comments on retry).
            const normalizedCommentStep = Array.isArray(commentStep)
              ? { ok: true as const, responses: commentStep }
              : commentStep;
            if (!normalizedCommentStep?.ok) {
              throw new PartialCommentStepError(
                normalizedCommentStep?.responses ?? [],
                normalizedCommentStep?.totalTargets,
                normalizedCommentStep?.status,
                normalizedCommentStep?.message ?? 'Partial comment failure'
              );
            }
            let result = normalizedCommentStep.responses;
            // Same deleted-after-claim bail as post-social above.
            if (!result?.length) {
              return;
            }
            assertPublishResponsesAccepted(
              result,
              post.integration?.providerIdentifier ?? ''
            );
            if (existingRetryState?.completedPostId) {
              // Merge the targets that succeeded on the earlier attempt with the
              // ones this retry completed, preserving their original order
              // (successes are always a prefix of the fan-out).
              const [first] = result;
              const cleanedSettings = parseSettingsObject(
                postsList[i].settings
              );
              delete cleanedSettings[PARTIAL_COMMENT_RETRY_KEY];
              const merged = {
                ...first,
                postId: [
                  existingRetryState.completedPostId,
                  first?.postId,
                ]
                  .filter(Boolean)
                  .join(','),
                releaseURL: [
                  existingRetryState.completedReleaseURL,
                  first?.releaseURL,
                ]
                  .filter(Boolean)
                  .join(','),
                settings: {
                  ...cleanedSettings,
                  ...(first?.settings || {}),
                },
              };
              result = [merged, ...result.slice(1)];
            }
            publishResult = result;
          }

          const outcomeUnknownResponse = (publishResult || []).find(
            (response: any) =>
              String(response?.status || '')
                .trim()
                .toLowerCase() === SOCIAL_POST_STATUS_OUTCOME_UNKNOWN
          );
          if (outcomeUnknownResponse) {
            // The provider accepted the write but could not confirm the
            // platform id (e.g. Reddit's submit websocket went silent and the
            // submitted-listing lookup found nothing). The post may already be
            // live, so this is not a definite failure: mark it for review and
            // send the neutral outcome-unknown notice, never the failure notice
            // or post.failed webhook that invite a duplicate retry. A failure
            // in these review steps must propagate (Inngest retries them using
            // the memoized publish result), not fall into the publish-failure
            // catch below.
            handlingOutcomeUnknown = true;
            const baseReviewMessage =
              typeof outcomeUnknownResponse.error === 'string' &&
              outcomeUnknownResponse.error.trim()
                ? redactError(outcomeUnknownResponse.error.trim(), 500)
                : OUTCOME_UNKNOWN_REVIEW_MESSAGE;
            const unknownPostId =
              typeof outcomeUnknownResponse.postId === 'string'
                ? outcomeUnknownResponse.postId.trim()
                : '';
            const unknownReleaseURL =
              typeof outcomeUnknownResponse.releaseURL === 'string'
                ? outcomeUnknownResponse.releaseURL.trim()
                : '';
            const resolvedSummary =
              formatReleaseUrlsWithDestinations(unknownReleaseURL);
            const reviewMessage = resolvedSummary
              ? `${baseReviewMessage} Already published: ${resolvedSummary}.`
              : baseReviewMessage;
            if (unknownPostId) {
              await step.run('save-partial-outcome-unknown', async () => {
                if (typeof postActivity.savePartialPost === 'function') {
                  await postActivity.savePartialPost(
                    postsList[i].id,
                    unknownPostId,
                    unknownReleaseURL,
                    organizationId
                  );
                }
              });
            }
            await step.run('mark-outcome-unknown', () =>
              postActivity.changeState(
                postsList[i].id,
                'ERROR',
                organizationId,
                reviewMessage,
                i === 0 ? postsList : [postsList[i]]
              )
            );
            const integrationName =
              post?.integration?.name ??
              capitalize(post?.integration?.providerIdentifier ?? '');
            if (splitReleaseUrls(unknownReleaseURL).length) {
              await step.run('notify-outcome-unknown', () =>
                postActivity.notifyPostPublishOutcomeUnknown(
                  post.organizationId,
                  integrationName,
                  post.id,
                  reviewMessage,
                  unknownReleaseURL
                )
              );
            } else {
              await step.run('notify-outcome-unknown', () =>
                postActivity.notifyPostPublishOutcomeUnknown(
                  post.organizationId,
                  integrationName,
                  post.id,
                  reviewMessage
                )
              );
            }
            if (i === 0) {
              return;
            }
            break postItems;
          }

          if (publishResult) {
            postsResults.push(...publishResult);
          }
          assertPlatformPostId(
            post.integration.providerIdentifier,
            postsResults[i]
          );
          break;
        } catch (err) {
          if (handlingOutcomeUnknown) {
            throw err;
          }
          const rawErrorMessage = (err as any)?.message;
          const safeErrorMessage =
            typeof rawErrorMessage === 'string' && rawErrorMessage
              ? redactError(rawErrorMessage, 500)
              : rawErrorMessage;
          const stateError =
            typeof rawErrorMessage === 'string' &&
            rawErrorMessage &&
            safeErrorMessage !== rawErrorMessage
              ? safeErrorMessage
              : err;

          if (
            err instanceof RefreshTokenError ||
            (err as any)?.name === 'RefreshTokenError'
          ) {
            // RefreshTokenError is non-retriable, so this catch runs on the
            // first provider rejection instead of after Inngest burns its
            // retries on the same dead token. Attempt exactly one refresh: on
            // success the post step re-runs with the rotated token; on failure
            // RefreshIntegrationService flags the channel refreshNeeded and
            // disconnects/notifies it, and the post is marked ERROR below.
            // 2.5 — return ONLY a non-secret signal from this step. The rotated
            // token is persisted to the DB by refreshTokenWithCause; the retried
            // post-social step re-reads it via _withDecryptedIntegration. The
            // plaintext accessToken/refreshToken must never enter Inngest step
            // state, so the mapping happens INSIDE the step.run closure.
            const refresh = await step.run('refresh-token', async () => {
              const result = await postActivity.refreshTokenWithCause(
                post.integration,
                safeErrorMessage || ''
              );
              return {
                refreshed: !!(result && result.accessToken),
                ...(result && result.expiresIn
                  ? { expiresIn: result.expiresIn }
                  : {}),
              };
            });
            if (!refresh.refreshed) {
              const isRoot = i === 0;
              await step.run('mark-error-refresh-failed', () =>
                postActivity.changeState(
                  isRoot ? postsList[0].id : postsList[i].id,
                  'ERROR',
                  organizationId,
                  stateError,
                  isRoot ? postsList : [postsList[i]]
                )
              );

              if (isRoot) {
                return;
              }

              // The root is live: run the post-loop steps for it, as 2.3 does.
              break postItems;
            }
            // 2.5 — do NOT copy the token into `post.integration` (that value
            // would ride into the next step's serialized state). The retried
            // post-social step re-reads the DB-persisted rotated token.
            continue;
          }

          // 2.3 — for a mid-thread (i>0) failure, mark ONLY the failed child ERROR
          // and leave the already-PUBLISHED root live; a root (i===0) failure marks
          // the whole group ERROR.
          const isRoot = i === 0;
          const partial = !isRoot ? partialResponsesFromError(err) : undefined;
          if (partial) {
            // A fan-out wrote to some targets before failing. Persist the
            // successful ids/links and the unfinished-target plan BEFORE marking
            // the row ERROR so a manual retry resumes only the remaining targets.
            const previousState = readPartialCommentRetry(postsList[i]);
            const newIds = partial.responses.flatMap((response: any) =>
              releaseIdList(response?.postId)
            );
            const newUrls = partial.responses
              .map((response: any) => response?.releaseURL)
              .filter(Boolean);
            const completedPostId = [
              previousState?.completedPostId,
              newIds.join(','),
            ]
              .filter(Boolean)
              .join(',');
            const completedReleaseURL = [
              previousState?.completedReleaseURL,
              newUrls.join(','),
            ]
              .filter(Boolean)
              .join(',');
            const completedCount =
              (previousState?.completedCount ?? 0) + newIds.length;
            const callPostIds = releaseIdList(attemptedPostId);
            const pendingPostId = callPostIds
              .slice(newIds.length)
              .join(',');
            const callLastIds = releaseIdList(attemptedLastCommentId);
            const pairLast =
              !!attemptedLastCommentId &&
              callLastIds.length === callPostIds.length;
            const pendingLastCommentId = pairLast
              ? callLastIds.slice(newIds.length).join(',')
              : undefined;
            const totalTargets =
              previousState?.totalTargets ??
              partial.totalTargets ??
              completedCount + releaseIdList(pendingPostId).length;
            const updatedSettings = {
              ...parseSettingsObject(postsList[i].settings),
              [PARTIAL_COMMENT_RETRY_KEY]: {
                pendingPostId,
                ...(pendingLastCommentId !== undefined
                  ? { pendingLastCommentId }
                  : {}),
                completedPostId,
                completedReleaseURL,
                completedCount,
                totalTargets,
              },
            };
            await step.run('save-partial-comment', async () => {
              await postActivity.updatePostSettings(
                postsList[i].id,
                JSON.stringify(updatedSettings),
                organizationId
              );
              // Keep the completed release ids/links on the ERROR row as well
              // when the activity exposes the partial-release writer.
              if (typeof postActivity.savePartialPost === 'function') {
                await postActivity.savePartialPost(
                  postsList[i].id,
                  completedPostId,
                  completedReleaseURL,
                  organizationId
                );
              }
            });
          }
          await step.run('mark-error', () =>
            postActivity.changeState(
              isRoot ? postsList[0].id : postsList[i].id,
              'ERROR',
              organizationId,
              stateError,
              isRoot ? postsList : [postsList[i]]
            )
          );

          // 2.3 — always notify on failure (not only for BadBodyError).
          await step.run('notify-post-failed', () =>
            postActivity.notifyPostFailed(
              post.organizationId,
              post?.integration?.name ?? '',
              post.id,
              isRoot ? undefined : 'comment',
              safeErrorMessage
            )
          );

          if (isRoot) {
            return;
          }

          // The root is published — stop posting further thread items but continue
          // to the post-loop steps (send-webhooks/plugs) for the live root.
          break postItems;
        }
      }

      if (postsResults.length === before) {
        return;
      }

      // KAN-938 — the provider accepted the post; persist the live state and
      // release id. This is NOT part of the publish try: if the write fails, the
      // write is retried under a fresh step id below instead of flipping the
      // live post to ERROR. The run must not fail here either: a failed run would
      // leave the row PUBLISHING for the stale-claim recovery to flag ERROR.
      try {
        await step.run('update-post', () =>
          postActivity.updatePost(
            postsList[i].id,
            postsResults[i].postId,
            postsResults[i].releaseURL,
            organizationId,
            postsResults[i].settings,
            postsResults[i].additionalReleases
          )
        );
      } catch (err) {
        logger.error?.(
          `Post ${post.id} was published but its release id could not be recorded; retrying: ${redactError(
            err instanceof Error ? err.message : String(err),
            500
          )}`
        );
        // A rethrown StepError is final in Inngest: the run would fail with the
        // row left PUBLISHING, and stale-claim recovery would flag it ERROR even
        // though the post is live. Retry the write under a new step id instead
        // (fresh retry budget; only reached on this path, so replay-safe).
        await step.run('record-published', () =>
          postActivity.updatePost(
            postsList[i].id,
            postsResults[i].postId,
            postsResults[i].releaseURL,
            organizationId,
            postsResults[i].settings,
            postsResults[i].additionalReleases
          )
        );
      }

      if (i === 0) {
        // KAN-938 — a published notification is a side effect, never a publish
        // outcome. A failure here is logged and swallowed so the live post stays
        // PUBLISHED and the user never receives a false "post failed".
        try {
          await step.run('notify-published', () =>
            postActivity.notifyPostPublished(
              post.integration.organizationId,
              capitalize(post.integration.providerIdentifier),
              postsResults[0].releaseURL,
              post.id
            )
          );
        } catch (err) {
          logger.warn?.(
            `Post ${post.id} was published but the published notification failed: ${redactError(
              err instanceof Error ? err.message : String(err),
              500
            )}`
          );
        }
      }
    }

    if (postsResults.length > 0 && postsResults.length === postsList.length) {
      try {
        await step.run('post-thread-finisher', () =>
          postActivity.postThreadFinisher(
            postsResults[0].postId,
            postsResults.length === 1
              ? undefined
              : postsResults[postsResults.length - 1].postId,
            post.integration,
            postsList[0]
          )
        );
      } catch (err) {
        await step.run('notify-thread-finisher-failed', () =>
          postActivity.notifyPostFailed(
            post.organizationId,
            post?.integration?.name ?? '',
            post.id,
            'comment',
            (err as any)?.message
              ? redactError((err as any).message, 500)
              : undefined
          )
        );
      }
    }

    // A resumed child retry only completes the unfinished thread item(s) and
    // the thread finisher above. Root-level side effects (webhooks, plugs,
    // recurrence, first comment) already ran in the original publish run and
    // must not fire a second time.
    if (isResumedChildRetry) {
      return;
    }

    // First Comment (2F/4.4d) — crash-safe: post the comment in one step, then
    // record the idempotency marker in a separate step via a partial JSON merge
    // against FRESH settings (not the pre-publish snapshot). The record step is
    // NOT swallowed — a failed write surfaces so a re-run can't double-post
    // (the memoized post-first-comment step will not re-execute the comment).
    if (await waitForResume('first-comment')) {
      return;
    }

    // Occurrence identity for the first-comment marker. Recurrences reuse the
    // same root Post row (and therefore the same settings blob) for every
    // occurrence, so a plain `firstCommentPostedAt` marker from occurrence N
    // would suppress the comment on occurrence N+1. Repeat events carry the
    // scheduled occurrence in `occurrenceDate`; a plain run (including a retry
    // of a failed recurrence, which re-queues without `repeat`) uses the post's
    // publish date. Normalise it so retries compare the same instant.
    const firstCommentOccurrence = dayjs(currentOccurrenceDate).toISOString();

    // Every run of a recurring post is scoped per occurrence — not just repeat
    // events. `PostsService.retryPost` re-sends a plain `post/publish` with a
    // fresh `publishDate`, so a retried occurrence must not be suppressed by
    // the marker left by the previous one.
    const perOccurrence = !!(repeat || post.intervalInDays);

    const firstCommentPosted = await step.run(
      'post-first-comment',
      async () => {
        const parsedSettings = JSON.parse(post.settings || '{}');
        const firstComment = parsedSettings?.firstComment;
        // Non-recurring posts keep the original "posted once per post row"
        // behaviour. Recurrences are idempotent per occurrence: a marker from
        // an earlier occurrence must not suppress this one, but a replay of
        // this exact occurrence must not comment twice.
        const alreadyPosted = perOccurrence
          ? parsedSettings?.firstCommentOccurrenceDate ===
            firstCommentOccurrence
          : parsedSettings?.firstCommentPostedAt ||
            parsedSettings?.firstCommentId;

        if (!firstComment || alreadyPosted || postsResults.length === 0) {
          return null;
        }

        const supports = await postActivity.supportsFirstComment(
          post.integration
        );
        if (!supports) {
          await postActivity.notifyFirstCommentUnsupported(
            post.organizationId,
            capitalize(post.integration?.providerIdentifier ?? ''),
            post.id
          );
          return null;
        }

        try {
          const firstCommentResult = assertPublishResponsesAccepted(
            await postActivity.postFirstComment(
              postsResults[0].postId,
              post.integration,
              firstComment,
              JSON.parse(post.settings || '{}'),
              currentOccurrenceIso
            ),
            post.integration?.providerIdentifier ?? ''
          );
          const postedComment = Array.isArray(firstCommentResult)
            ? firstCommentResult[0]
            : undefined;
          return {
            firstCommentId: postedComment?.postId ?? null,
            firstCommentReleaseURL: postedComment?.releaseURL ?? null,
          };
        } catch (err) {
          await postActivity.notifyFirstCommentFailed(
            post.organizationId,
            capitalize(post.integration?.providerIdentifier ?? ''),
            post.id
          );
          return null;
        }
      }
    );

    if (firstCommentPosted) {
      await step.run('record-first-comment', async () => {
        const fresh = await postActivity.getPost(organizationId, postId);
        const freshSettings = JSON.parse(
          (fresh as any)?.settings || post.settings || '{}'
        );
        const updatedSettings = {
          ...freshSettings,
          firstCommentId: firstCommentPosted.firstCommentId,
          firstCommentReleaseURL: firstCommentPosted.firstCommentReleaseURL,
          firstCommentPostedAt: new Date().toISOString(),
          firstCommentOccurrenceDate: firstCommentOccurrence,
        };
        await postActivity.updatePostSettings(
          postsList[0].id,
          JSON.stringify(updatedSettings),
          organizationId
        );
      });
    }

    await step.run('send-webhooks', () =>
      postActivity.sendWebhooks(
        postsList[0].id,
        post.organizationId,
        post.integration.id
      )
    );

    const internalPlugsList = await step.run('internal-plugs', () =>
      postActivity.internalPlugs(post.integration, JSON.parse(post.settings))
    );

    const globalPlugsList = await step.run('global-plugs', () =>
      postActivity.globalPlugs(post.integration)
    );

    // Keep the repeat slot for any nonzero interval (including legacy negative
    // values) so the plug list's step ids stay identical to v1.6.0/release.
    // The send below is gated on a positive interval (KAN-635): a stored zero
    // or negative value publishes once and stops, like null.
    const intervalInDays = post.intervalInDays ?? 0;
    const repeatPost = !intervalInDays
      ? []
      : [
          {
            type: 'repeat-post' as const,
            delay:
              intervalInDays * 24 * 60 * 60 * 1000 -
              (new Date().getTime() - startTime.getTime()),
          },
        ];

    let list = sortBy(
      [
        ...internalPlugsList,
        ...globalPlugsList.map((current: any) =>
          Array.from({ length: current.totalRuns }).map((_, idx) => ({
            ...current,
            delay: current.delay * (idx + 1),
          }))
        ).flat(),
        ...repeatPost,
      ],
      'delay'
    );

    let plugIndex = 0;
    while (list.length > 0) {
      const todo = list.shift();
      const currentIndex = plugIndex++;
      await step.sleep(`wait-plug-delay-${currentIndex}`, Math.max(0, Number(todo.delay ?? 0)));

      if (todo.type === 'repeat-post') {
        if (await isPaused(`repeat-${currentIndex}`)) {
          return;
        }
      } else if (await waitForResume(`plug-${currentIndex}`)) {
        return;
      }

      if (todo.type === 'internal-plug') {
        await step.run(`process-internal-plug-${currentIndex}`, async () => {
          let integration = post.integration;
          for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            try {
              await postActivity.processInternalPlug({
                ...todo,
                post: postsResults[0].postId,
              } as any);
              break;
            } catch (err) {
              if (err instanceof RefreshTokenError && attempt < MAX_RETRIES - 1) {
                integration = await postActivity.getIntegrationById(
                  organizationId,
                  todo.integration
                );
                const refresh = await postActivity.refreshTokenWithCause(
                  integration,
                  err?.message || ''
                );
                if (!refresh || !refresh.accessToken) {
                  break;
                }
                continue;
              }
              if (err instanceof BadBodyError) {
                break;
              }
              break;
            }
          }
        });
      }

      if (todo.type === 'global') {
        const process = await step.run(`process-global-plug-${currentIndex}`, async () => {
          const integration = post.integration;
          for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
            try {
              return await postActivity.processPlug({
                ...todo,
                postId: postsResults[0].postId,
              } as any);
            } catch (err) {
              if (err instanceof RefreshTokenError && attempt < MAX_RETRIES - 1) {
                const refresh = await postActivity.refreshTokenWithCause(
                  integration,
                  err?.message || ''
                );
                if (!refresh || !refresh.accessToken) {
                  return false;
                }
                continue;
              }
              if (err instanceof BadBodyError) {
                return false;
              }
              return false;
            }
          }
          return false;
        });
        if (process) {
          list = list.filter((current: any) => current.plugId !== todo.plugId);
        }
      }

      if (todo.type === 'repeat-post' && intervalInDays > 0) {
        const nextOccurrence = dayjs(currentOccurrenceDate).add(
          intervalInDays,
          'day'
        );
        const nextOccurrenceDate = nextOccurrence.toISOString();
        await step.sendEvent(`repeat-post-${currentIndex}`, {
          name: 'post/publish',
          data: {
            taskQueue,
            postId,
            organizationId,
            maxConcurrentJob,
            postNow: true,
            repeat: true,
            occurrenceDate: nextOccurrenceDate,
            repeatGeneration: currentRepeatGeneration,
          },
          // Stable for this occurrence across executor retries, but distinct from
          // every earlier and later occurrence of the same recurring post.
          id: `post_${post.id}_repeat_${currentIndex}_${nextOccurrence.valueOf()}`,
        });
      }
    }
  };

export const createPostPublishFunctions = (postActivity: PostActivity) =>
  Array.from(taskQueueLimits.entries()).map(([taskQueue, limit]) =>
    inngest.createFunction(
      {
        id: `post-publish-${taskQueue}`,
        concurrency: { limit, key: 'event.data.organizationId' },
        cancelOn: [
          {
            event: 'post/cancel',
            if: 'async.data.postId == event.data.postId',
          },
        ],
        triggers: [
          { event: postPublishEvent, if: `event.data.taskQueue == "${taskQueue}"` },
        ],
      },
      runPostPublish(postActivity)
    )
  );
