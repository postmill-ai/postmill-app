import { afterEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { CreationMethod, Prisma } from '@prisma/client';
import { createHostDate } from '@postmill-ai/helpers/testing/host-timezone';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  AGED_OUT_PUBLISHING_ERROR,
  AGED_OUT_QUEUE_ERROR,
  PostsRepository,
  STALE_PUBLISHING_BATCH_SIZE,
} from './posts.repository';

dayjs.extend(utc);

describe('PostsRepository', () => {
  describe('claimForPublish (0.7)', () => {
    it('flips exactly a QUEUE, non-deleted row to PUBLISHING and returns the count', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      const count = await repository.claimForPublish('post-1', 'org-1');

      expect(count).toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
          organization: { pausedAt: null },
          state: 'QUEUE',
          pausedAt: null,
          deletedAt: null,
          publishDate: { not: null },
          integrationId: { not: null },
        },
        data: {
          state: 'PUBLISHING',
          publishClaimedAt: expect.any(Date),
          publishAttemptedAt: null,
        },
      });
    });

    it('records the Inngest run id atomically with the claim (KAN-948)', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      await repository.claimForPublish('post-1', 'org-1', 'run-1');

      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            state: 'PUBLISHING',
            publishClaimedAt: expect.any(Date),
            publishAttemptedAt: null,
            publishRunId: 'run-1',
          },
        })
      );
    });

    it('returns 0 when the row is no longer QUEUE (already claimed / published)', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      expect(await repository.claimForPublish('post-1', 'org-1')).toBe(0);
    });

    it('does not claim a post from a different org', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      await repository.claimForPublish('post-1', 'org-a');

      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-a',
          organization: { pausedAt: null },
          state: 'QUEUE',
          pausedAt: null,
          deletedAt: null,
          publishDate: { not: null },
          integrationId: { not: null },
        },
        data: {
          state: 'PUBLISHING',
          publishClaimedAt: expect.any(Date),
          publishAttemptedAt: null,
        },
      });
    });
  });

  describe('claimChildForPublish (KAN-2817)', () => {
    it('accepts QUEUE, DRAFT and ERROR children while keeping the root/tenant guards', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      const count = await repository.claimChildForPublish(
        'child-1',
        'org-1',
        'run-1'
      );

      expect(count).toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'child-1',
          organizationId: 'org-1',
          organization: { pausedAt: null },
          parentPostId: { not: null },
          state: { in: ['QUEUE', 'DRAFT', 'ERROR'] },
          pausedAt: null,
          deletedAt: null,
          publishDate: { not: null },
          integrationId: { not: null },
        },
        data: {
          state: 'PUBLISHING',
          publishClaimedAt: expect.any(Date),
          publishAttemptedAt: null,
          publishRunId: 'run-1',
        },
      });
    });

    it('never claims PUBLISHING or PUBLISHED rows (owned by another run / repost rule)', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      expect(await repository.claimChildForPublish('child-1', 'org-1')).toBe(0);

      const where = updateMany.mock.calls[0][0].where;
      expect(where.parentPostId).toEqual({ not: null });
      expect(where.state).toEqual({ in: ['QUEUE', 'DRAFT', 'ERROR'] });
      expect(where.state.in).not.toContain('PUBLISHING');
      expect(where.state.in).not.toContain('PUBLISHED');
      expect(updateMany.mock.calls[0][0].data).toEqual({
        state: 'PUBLISHING',
        publishClaimedAt: expect.any(Date),
        publishAttemptedAt: null,
      });
    });
  });

  describe('repeat execution claims', () => {
    it('claims only the active generation and a later unclaimed occurrence', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };
      const occurrence = new Date('2026-07-08T00:00:00.000Z');

      const count = await repository.claimForRepeat(
        'post-1',
        'org-1',
        4,
        occurrence
      );

      expect(count).toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
          organization: { pausedAt: null },
          state: 'PUBLISHED',
          intervalInDays: { not: null },
          repeatGeneration: 4,
          deletedAt: null,
          OR: [
            { lastRepeatOccurrence: null },
            { lastRepeatOccurrence: { lt: occurrence } },
          ],
        },
        data: { lastRepeatOccurrence: occurrence },
      });
    });

    it('claims a resume-dispatched occurrence while the missed-post hold remains', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      await expect(
        repository.claimForRepeat(
          'post-1',
          'org-1',
          4,
          new Date('2026-07-08T00:00:00.000Z')
        )
      ).resolves.toBe(1);
      expect(updateMany.mock.calls[0][0].where).not.toHaveProperty('pausedAt');
      expect(updateMany.mock.calls[0][0].where.organization).toEqual({
        pausedAt: null,
      });
    });

    it('advances the restart generation and resets its occurrence cursor', async () => {
      const update = vi.fn().mockResolvedValue({ repeatGeneration: 5 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await expect(
        repository.startRepeatGeneration('post-1', 'org-1')
      ).resolves.toEqual({ repeatGeneration: 5 });
      expect(update).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
          state: 'PUBLISHED',
          intervalInDays: { not: null },
          deletedAt: null,
        },
        data: { repeatGeneration: { increment: 1 }, lastRepeatOccurrence: null },
        select: { repeatGeneration: true },
      });
    });
  });

  describe('changePostStatus', () => {
    it('atomically restricts public status changes to mutable source states', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      await expect(repository.changePostStatus('post-1', 'QUEUE', 'org-1')).resolves.toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
          state: { in: ['DRAFT', 'QUEUE', 'ERROR'] },
          deletedAt: null,
        },
        data: { state: 'QUEUE' },
      });
    });

    it('writes a bumped publishDate when re-queueing (KAN-2821)', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };
      const publishDate = new Date('2026-12-20T12:01:00.000Z');

      await expect(
        repository.changePostStatus('post-1', 'QUEUE', 'org-1', publishDate)
      ).resolves.toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
          state: { in: ['DRAFT', 'QUEUE', 'ERROR'] },
          deletedAt: null,
        },
        data: { state: 'QUEUE', publishDate },
      });
    });
  });

  describe('markPublishAttempt (KAN-948)', () => {
    it('stamps only this org’s PUBLISHING row', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      expect(
        await repository.markPublishAttempt('post-1', 'org-1')
      ).toBe(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1', state: 'PUBLISHING' },
        data: { publishAttemptedAt: expect.any(Date) },
      });
    });
  });

  describe('getPostById', () => {
    it('only returns live, org-scoped posts', async () => {
      const findUnique = vi.fn().mockResolvedValue(null);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findUnique } } };

      await expect(repository.getPostById('post-1', 'org-1')).resolves.toBeNull();

      expect(findUnique).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1', deletedAt: null },
        include: { integration: true },
      });
    });
  });

  describe('recoverStalePublishing (KAN-948)', () => {
    it('re-queues only rows that were claimed but never attempted', async () => {
      const attemptedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const claimedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'never-attempted',
          organizationId: 'org-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: null,
          // A release id is left over from an earlier cycle; not evidence.
          releaseId: 'old-release',
          integration: { name: 'X' },
        },
        {
          id: 'attempted',
          organizationId: 'org-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: attemptedAt,
          releaseId: null,
          integration: { name: 'Bluesky' },
        },
        {
          id: 'unstamped',
          organizationId: 'org-2',
          publishClaimedAt: null,
          publishAttemptedAt: null,
          releaseId: null,
          integration: null,
        },
      ]);
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const updateManyAndReturn = vi.fn().mockResolvedValue([
        { id: 'attempted' },
        { id: 'unstamped' },
      ]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = {
        model: { post: { findMany, updateMany, updateManyAndReturn } },
      };

      const result = await repository.recoverStalePublishing();

      expect(result).toEqual({
        reset: 1,
        flagged: [
          { id: 'attempted', organizationId: 'org-1', integrationName: 'Bluesky' },
          { id: 'unstamped', organizationId: 'org-2', integrationName: '' },
        ],
      });

      const queued = updateMany.mock.calls.find(
        ([call]) => call.data.state === 'QUEUE'
      )![0];
      expect(queued.where.id.in).toEqual(['never-attempted']);
      expect(queued.where.publishAttemptedAt).toBeNull();

      // No reconcile branch: a stale release id never becomes PUBLISHED.
      expect(
        updateMany.mock.calls.some(([call]) => call.data.state === 'PUBLISHED')
      ).toBe(false);

      expect(updateManyAndReturn).toHaveBeenCalledTimes(1);
      const flagged = updateManyAndReturn.mock.calls[0][0];
      expect(flagged.where.id.in).toEqual(['attempted', 'unstamped']);
      expect(flagged.data).toEqual({
        state: 'ERROR',
        error: expect.stringContaining('Publish outcome unknown'),
      });
      expect(flagged.select).toEqual({ id: true });
    });

    it('flags a claimed-but-never-attempted thread child ERROR for manual retry instead of re-queueing it (KAN-2776)', async () => {
      const claimedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'child-never-attempted',
          organizationId: 'org-1',
          parentPostId: 'root-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: null,
          integration: { name: 'X' },
        },
      ]);
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const updateManyAndReturn = vi
        .fn()
        .mockResolvedValue([{ id: 'child-never-attempted' }]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = {
        model: { post: { findMany, updateMany, updateManyAndReturn } },
      };

      const result = await repository.recoverStalePublishing();

      expect(result).toEqual({
        reset: 0,
        flagged: [
          {
            id: 'child-never-attempted',
            organizationId: 'org-1',
            integrationName: 'X',
          },
        ],
      });
      // The root-only missing-post finder can never dispatch a child, and the
      // aged-out sweep/retry path only accept ERROR rows, so re-queueing would
      // strand it. Flag it ERROR instead so the user can retry it.
      expect(updateMany).not.toHaveBeenCalled();
      const flagged = updateManyAndReturn.mock.calls[0][0];
      expect(flagged.where.id.in).toEqual(['child-never-attempted']);
      expect(flagged.data).toEqual({
        state: 'ERROR',
        error: expect.stringContaining('Publish outcome unknown'),
      });
      expect(findMany.mock.calls[0][0].select.parentPostId).toBe(true);
    });

    it('reports only rows whose flag write actually won the race', async () => {
      const claimedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'already-published',
          organizationId: 'org-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: claimedAt,
          integration: { name: 'X' },
        },
        {
          id: 'still-publishing',
          organizationId: 'org-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: claimedAt,
          integration: { name: 'X' },
        },
      ]);
      // A live run completed the first row before the flag write.
      const updateManyAndReturn = vi
        .fn()
        .mockResolvedValue([{ id: 'still-publishing' }]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = {
        model: { post: { findMany, updateManyAndReturn } },
      };

      const result = await repository.recoverStalePublishing();

      expect(result.reset).toBe(0);
      expect(result.flagged).toEqual([
        {
          id: 'still-publishing',
          organizationId: 'org-1',
          integrationName: 'X',
        },
      ]);
    });

    it('reports every flagged row on retry after the batch flag write fails', async () => {
      const claimedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const staleRows = ['row-a', 'row-b'].map((id) => ({
        id,
        organizationId: 'org-1',
        publishClaimedAt: claimedAt,
        publishAttemptedAt: claimedAt,
        integration: { name: 'X' },
      }));
      const findMany = vi.fn().mockResolvedValue(staleRows);
      // KAN-2404: the single batch update either commits all flags or none.
      // When it throws, both rows remain PUBLISHING for the retried step.
      const updateManyAndReturn = vi
        .fn()
        .mockRejectedValueOnce(new Error('database update failed'))
        .mockResolvedValueOnce([{ id: 'row-a' }, { id: 'row-b' }]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = {
        model: { post: { findMany, updateManyAndReturn } },
      };

      await expect(repository.recoverStalePublishing()).rejects.toThrow(
        'database update failed'
      );

      const retry = await repository.recoverStalePublishing();

      expect(retry.flagged).toEqual([
        { id: 'row-a', organizationId: 'org-1', integrationName: 'X' },
        { id: 'row-b', organizationId: 'org-1', integrationName: 'X' },
      ]);
      expect(updateManyAndReturn).toHaveBeenCalledTimes(2);
      for (const [call] of updateManyAndReturn.mock.calls) {
        expect(call.where.id.in).toEqual(['row-a', 'row-b']);
        expect(call.where.state).toBe('PUBLISHING');
      }
    });

    it('drains a large backlog in bounded, non-overlapping sweeps (KAN-2598)', async () => {
      const claimedAt = dayjs.utc().subtract(4, 'hour').toDate();
      const publishDate = dayjs.utc().subtract(4, 'hour').toDate();
      const backlogSize = STALE_PUBLISHING_BATCH_SIZE * 3 + 7;
      const pending = new Map<string, any>();
      for (let i = 0; i < backlogSize; i++) {
        const id = `post-${String(i).padStart(4, '0')}`;
        pending.set(id, {
          id,
          organizationId: 'org-1',
          publishClaimedAt: claimedAt,
          publishAttemptedAt: claimedAt,
          publishDate,
          integration: { name: 'X' },
        });
      }
      const findMany = vi.fn().mockImplementation(async (args: any) => {
        const rows = [...pending.values()].sort(
          (a, b) =>
            a.publishDate.getTime() - b.publishDate.getTime() ||
            a.id.localeCompare(b.id)
        );
        return rows.slice(0, args.take);
      });
      const updateManyAndReturn = vi
        .fn()
        .mockImplementation(async (args: any) => {
          const ids: string[] = args.where.id.in;
          return ids
            .filter((id) => pending.has(id))
            .map((id) => {
              pending.delete(id);
              return { id };
            });
        });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = {
        model: { post: { findMany, updateManyAndReturn } },
      };

      const seen: string[] = [];
      let sweeps = 0;
      while (pending.size > 0) {
        sweeps += 1;
        const result = await repository.recoverStalePublishing();
        expect(result.flagged.length).toBeLessThanOrEqual(
          STALE_PUBLISHING_BATCH_SIZE
        );
        seen.push(...result.flagged.map((row) => row.id));
        expect(sweeps).toBeLessThanOrEqual(Math.ceil(backlogSize / STALE_PUBLISHING_BATCH_SIZE));
      }

      // Every sweep claims only a bounded page; the next sweep continues the
      // remaining backlog instead of re-claiming the same oldest rows.
      expect(seen).toHaveLength(backlogSize);
      expect(new Set(seen).size).toBe(backlogSize);
      expect(sweeps).toBe(Math.ceil(backlogSize / STALE_PUBLISHING_BATCH_SIZE));
      expect(findMany).toHaveBeenCalledTimes(sweeps);
      for (const [args] of findMany.mock.calls) {
        expect(args.take).toBe(STALE_PUBLISHING_BATCH_SIZE);
        expect(args.orderBy).toEqual([
          { publishDate: 'asc' },
          { id: 'asc' },
        ]);
      }
      for (const [args] of updateManyAndReturn.mock.calls) {
        expect(args.where.id.in.length).toBeLessThanOrEqual(
          STALE_PUBLISHING_BATCH_SIZE
        );
      }
    });

    it('measures staleness from the claim, keeping only the 2-day publish-date floor', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      await repository.recoverStalePublishing();

      const where = findMany.mock.calls[0][0].where;
      expect(where.state).toBe('PUBLISHING');
      expect(where.deletedAt).toBeNull();
      expect(where.integrationId).toEqual({ not: null });
      const now = dayjs.utc();
      const lower = dayjs.utc(where.publishDate.gte);
      expect(where.publishDate.lt).toBeUndefined();
      expect(Math.abs(lower.diff(now, 'hour') + 48)).toBeLessThanOrEqual(1);

      expect(where.OR).toHaveLength(2);
      expect(where.OR[0].publishClaimedAt).toBeNull();
      const unclaimedBefore = dayjs.utc(where.OR[0].publishDate.lt);
      expect(
        Math.abs(unclaimedBefore.diff(now, 'hour') + 3)
      ).toBeLessThanOrEqual(1);
      const claimedBefore = dayjs.utc(where.OR[1].publishClaimedAt.lt);
      expect(Math.abs(claimedBefore.diff(now, 'hour') + 3)).toBeLessThanOrEqual(1);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('gives marker-less rows the three-hour publish-date grace, not an immediate flag', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany: vi.fn() } } };

      await repository.recoverStalePublishing();

      const where = findMany.mock.calls[0][0].where;
      const now = dayjs.utc();
      const grace = dayjs.utc(where.OR[0].publishDate.lt);
      expect(where.OR[0].publishClaimedAt).toBeNull();
      expect(Math.abs(grace.diff(now, 'hour') + 3)).toBeLessThanOrEqual(1);
      // A recent marker-less row (publishDate two minutes ago) is inside the
      // grace window, so it is not stale and cannot be failed or cancelled.
      expect(dayjs.utc().subtract(2, 'minute').isBefore(grace)).toBe(false);
    });
  });

  describe('updatePost', () => {
    it('stores provider-returned settings with the release id', async () => {
      const update = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };
      const settings = { __type: 'slack', channel: 'C_STORED' };

      await repository.updatePost(
        'post-1',
        '1700000000.000100',
        'https://example.com/post',
        'org-1',
        settings,
      );

      expect(update).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: {
          state: 'PUBLISHED',
          releaseURL: 'https://example.com/post',
          releaseId: '1700000000.000100',
          settings: JSON.stringify(settings),
          additionalReleases: Prisma.DbNull,
        },
      });
    });
  });

  describe('flagAgedOutQueueAsError (KAN-1084, KAN-2776)', () => {
    const matchesWhere = (row: any, where: any): boolean => {
      if (!where) return true;
      if (typeof where.state === 'string' && row.state !== where.state) {
        return false;
      }
      if (where.deletedAt === null && row.deletedAt != null) return false;
      if (where.integrationId?.not === null && row.integrationId == null) {
        return false;
      }
      if (where.pausedAt === null && row.pausedAt != null) return false;
      if (
        where.organization?.pausedAt === null &&
        row.organization?.pausedAt != null
      ) {
        return false;
      }
      if ('parentPostId' in where) {
        if (where.parentPostId === null) {
          if (row.parentPostId != null) return false;
        } else if (where.parentPostId?.not === null) {
          if (row.parentPostId == null) return false;
        }
      }
      if (typeof where.id === 'string' && row.id !== where.id) return false;
      if (where.id?.in && !where.id.in.includes(row.id)) return false;
      if (where.publishDate?.lt) {
        if (
          !row.publishDate ||
          row.publishDate.getTime() >= where.publishDate.lt.getTime()
        ) {
          return false;
        }
      }
      if (where.group?.in && !where.group.in.includes(row.group)) return false;
      return true;
    };

    const makeRepository = (rows: any[]) => {
      const updateMany = vi.fn(async (args: any) => {
        let count = 0;
        for (const row of rows) {
          if (!matchesWhere(row, args.where)) continue;
          Object.assign(row, args.data);
          count += 1;
        }
        return { count };
      });
      const findMany = vi.fn(async (args: any) =>
        rows.filter((row) => matchesWhere(row, args.where))
      );
      const repository = Object.create(
        PostsRepository.prototype
      ) as PostsRepository;
      (repository as any)._post = {
        model: { post: { updateMany, findMany } },
      };
      return { repository, updateMany, findMany };
    };

    const makeRow = (over: any = {}) => ({
      state: 'QUEUE',
      deletedAt: null,
      integrationId: 'int-1',
      pausedAt: null,
      organization: { pausedAt: null },
      parentPostId: null,
      delay: 0,
      group: 'g1',
      updatedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      ...over,
    });

    it('marks QUEUE root rows more than 2 days overdue ERROR with a retryable message', async () => {
      const now = dayjs.utc();
      const oldRoot = makeRow({
        id: 'root-old',
        publishDate: now.subtract(3, 'day').toDate(),
      });
      const recentRoot = makeRow({
        id: 'root-recent',
        publishDate: now.subtract(1, 'day').toDate(),
      });
      const { repository, updateMany, findMany } = makeRepository([
        oldRoot,
        recentRoot,
      ]);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(1);
      expect(oldRoot.state).toBe('ERROR');
      expect(oldRoot.error).toBe(AGED_OUT_QUEUE_ERROR);
      expect(recentRoot.state).toBe('QUEUE');
      const rootCall = updateMany.mock.calls[0][0];
      expect(rootCall.where).toEqual({
        state: 'QUEUE',
        deletedAt: null,
        integrationId: { not: null },
        pausedAt: null,
        organization: { pausedAt: null },
        parentPostId: null,
        publishDate: { lt: expect.any(Date) },
      });
      expect(rootCall.data).toEqual({
        state: 'ERROR',
        error: AGED_OUT_QUEUE_ERROR,
      });
      const cutoff = dayjs.utc(rootCall.where.publishDate.lt);
      expect(
        Math.abs(cutoff.diff(dayjs.utc().subtract(2, 'day'), 'minute'))
      ).toBeLessThanOrEqual(1);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            state: 'QUEUE',
            parentPostId: { not: null },
          }),
        })
      );
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('keeps thread children QUEUE while their cumulative comment-delay schedule is not yet overdue (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(2, 'day').subtract(12, 'hour').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHED',
        publishDate: rootDate,
        updatedAt: rootDate,
      });
      const c1 = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: rootDate,
        delay: 1440,
      });
      const c2 = makeRow({
        id: 'c2',
        parentPostId: 'c1',
        publishDate: rootDate,
        delay: 1440,
      });
      const c3 = makeRow({
        id: 'c3',
        parentPostId: 'c2',
        publishDate: rootDate,
        delay: 1440,
      });
      const rows = [root, c1, c2, c3];
      const { repository, updateMany } = makeRepository(rows);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(0);
      expect(rows.map((row) => row.state)).toEqual([
        'PUBLISHED',
        'QUEUE',
        'QUEUE',
        'QUEUE',
      ]);
      // Only the root pass ran; no child was flipped ERROR.
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany.mock.calls[0][0].where.parentPostId).toBeNull();
    });

    it('ages out thread children only after their own cumulative due time while keeping later children QUEUE (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(5, 'day').subtract(12, 'hour').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHED',
        publishDate: rootDate,
        updatedAt: rootDate,
      });
      const c1 = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: rootDate,
        delay: 1440,
      }); // due -4.5d
      const c2 = makeRow({
        id: 'c2',
        parentPostId: 'c1',
        publishDate: rootDate,
        delay: 1440,
      }); // due -3.5d
      const c3 = makeRow({
        id: 'c3',
        parentPostId: 'c2',
        publishDate: rootDate,
        delay: 1440,
      }); // due -2.5d
      const c4 = makeRow({
        id: 'c4',
        parentPostId: 'c3',
        publishDate: rootDate,
        delay: 1440,
      }); // due -1.5d (still inside window)
      const rows = [root, c1, c2, c3, c4];
      const { repository, updateMany } = makeRepository(rows);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(3);
      expect(rows.map((row) => row.state)).toEqual([
        'PUBLISHED',
        'ERROR',
        'ERROR',
        'ERROR',
        'QUEUE',
      ]);
      expect(c1.error).toBe(AGED_OUT_QUEUE_ERROR);
      const childCall = updateMany.mock.calls[1][0];
      expect(childCall.where.parentPostId).toEqual({ not: null });
      expect(childCall.where.id.in).toEqual(['c1', 'c2', 'c3']);
      expect(childCall.where.publishDate).toEqual({
        lt: expect.any(Date),
      });
      expect(childCall.data).toEqual({
        state: 'ERROR',
        error: AGED_OUT_QUEUE_ERROR,
      });
    });

    it('uses a retried child fresh publishDate + delay instead of the old root schedule (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(5, 'day').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHED',
        publishDate: rootDate,
        updatedAt: rootDate,
      });
      const childPublishDate = now
        .subtract(2, 'day')
        .subtract(12, 'hour')
        .toDate(); // still older than the 2-day queue cutoff
      const child = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: childPublishDate,
        delay: 1440, // retry due = publishDate + 24h = 1.5d ago, inside window
      });
      const { repository, updateMany } = makeRepository([root, child]);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(0);
      expect(child.state).toBe('QUEUE');
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('keeps later thread children QUEUE while an earlier retried ancestor waits its delay (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(4, 'day').subtract(12, 'hour').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHED',
        publishDate: rootDate,
        updatedAt: rootDate,
      }); // published 4.5 days ago
      const retried = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: now.toDate(),
        delay: 1440,
      }); // retried to a fresh publishDate and waiting its 24h delay
      const later = makeRow({
        id: 'c2',
        parentPostId: 'c1',
        publishDate: rootDate,
        delay: 1440,
      }); // still on the shared old root publishDate
      const laterStill = makeRow({
        id: 'c3',
        parentPostId: 'c2',
        publishDate: rootDate,
        delay: 1440,
      });
      const rows = [root, retried, later, laterStill];
      const { repository, updateMany } = makeRepository(rows);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(0);
      expect(rows.map((row) => row.state)).toEqual([
        'PUBLISHED',
        'QUEUE',
        'QUEUE',
        'QUEUE',
      ]);
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('ages out later thread children once the retried ancestor schedule is also overdue (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(10, 'day').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHED',
        publishDate: rootDate,
        updatedAt: rootDate,
      });
      const retried = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: now.subtract(4, 'day').toDate(),
        delay: 60,
      });
      const later = makeRow({
        id: 'c2',
        parentPostId: 'c1',
        publishDate: rootDate,
        delay: 60,
      });
      const rows = [root, retried, later];
      const { repository } = makeRepository(rows);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(2);
      expect(later.state).toBe('ERROR');
      expect(later.error).toBe(AGED_OUT_QUEUE_ERROR);
    });

    it('skips children while their root is actively publishing under a fresh claim (KAN-2776)', async () => {
      const now = dayjs.utc();
      const rootDate = now.subtract(5, 'day').toDate();
      const root = makeRow({
        id: 'root',
        state: 'PUBLISHING',
        publishDate: rootDate,
        updatedAt: now.toDate(),
      });
      const child = makeRow({
        id: 'c1',
        parentPostId: 'root',
        publishDate: rootDate,
        delay: 0,
      });
      const { repository, updateMany } = makeRepository([root, child]);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(0);
      expect(child.state).toBe('QUEUE');
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('heals a stranded child whose root chain is missing once its publishDate is aged out (KAN-2776)', async () => {
      const now = dayjs.utc();
      const orphan = makeRow({
        id: 'orphan-child',
        parentPostId: 'missing-root',
        publishDate: now.subtract(3, 'day').toDate(),
        delay: 0,
      });
      const { repository } = makeRepository([orphan]);

      const count = await repository.flagAgedOutQueueAsError();

      expect(count).toBe(1);
      expect(orphan.state).toBe('ERROR');
      expect(orphan.error).toBe(AGED_OUT_QUEUE_ERROR);
    });
  });

  describe('flagAgedOutPublishingAsError (KAN-1084)', () => {
    it('marks PUBLISHING rows past the 2-day floor ERROR, but only after a 3-hour untouched grace', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 2 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      const count = await repository.flagAgedOutPublishingAsError();

      expect(count).toBe(2);
      const args = updateMany.mock.calls[0][0];
      expect(args.where).toEqual({
        state: 'PUBLISHING',
        deletedAt: null,
        integrationId: { not: null },
        pausedAt: null,
        organization: { pausedAt: null },
        publishDate: { lt: expect.any(Date) },
        updatedAt: { lt: expect.any(Date) },
      });
      expect(args.data).toEqual({
        state: 'ERROR',
        error: AGED_OUT_PUBLISHING_ERROR,
      });
      // A changed publishDate alone is not enough: the row must be untouched for
      // the same 3-hour grace the recovery uses, so a just-claimed recovered run
      // is not flagged at the next sweep.
      const updatedBefore = dayjs.utc(args.where.updatedAt.lt);
      expect(
        Math.abs(updatedBefore.diff(dayjs.utc().subtract(3, 'hour'), 'minute'))
      ).toBeLessThanOrEqual(1);
      const publishBefore = dayjs.utc(args.where.publishDate.lt);
      expect(
        Math.abs(publishBefore.diff(dayjs.utc().subtract(2, 'day'), 'minute'))
      ).toBeLessThanOrEqual(1);
    });
  });

  describe('deletePost', () => {
    it('soft-deletes the whole group and returns every parent post id', async () => {
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }, { id: 'post-2' }]);
      const updateMany = vi.fn().mockResolvedValue({ count: 5 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      const result = await repository.deletePost('org-1', 'group-1');

      expect(findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', group: 'group-1', parentPostId: null },
        select: { id: true },
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', group: 'group-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result.count).toBe(5);
      expect(result.posts).toEqual([{ id: 'post-1' }, { id: 'post-2' }]);
      // Backwards-compatible single-post field (first parent).
      expect(result.post).toEqual({ id: 'post-1' });
    });

    it('collects parent ids BEFORE the soft-delete so the lookup is not filtered out', async () => {
      const order: string[] = [];
      const findMany = vi.fn().mockImplementation(async () => {
        order.push('findMany');
        return [{ id: 'post-1' }];
      });
      const updateMany = vi.fn().mockImplementation(async () => {
        order.push('updateMany');
        return { count: 1 };
      });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      await repository.deletePost('org-1', 'group-1');

      expect(order).toEqual(['findMany', 'updateMany']);
    });

    it('returns post:null and an empty list when nothing matched', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const updateMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      const result = await repository.deletePost('org-1', 'missing-group');

      expect(result).toEqual({ count: 0, post: null, posts: [] });
    });
  });

  describe('deletePostsForGroups', () => {
    it('soft-deletes 1,000 posts in one update statement and reads parent ids once', async () => {
      const groups = Array.from({ length: 1_000 }, (_, index) => `group-${index}`);
      const parentPosts = groups.map((_, index) => ({ id: `post-${index}` }));
      const findMany = vi.fn().mockResolvedValue(parentPosts);
      const updateMany = vi.fn().mockResolvedValue({ count: 1_000 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      const result = await repository.deletePostsForGroups('org-1', groups);

      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          group: { in: groups },
          parentPostId: null,
        },
        select: { id: true },
      });
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          group: { in: groups },
        },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result).toEqual({ count: 1_000, posts: parentPosts });
    });

    it('returns immediately without querying when there are no groups', async () => {
      const findMany = vi.fn();
      const updateMany = vi.fn();
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany, updateMany } } };

      await expect(
        repository.deletePostsForGroups('org-1', [])
      ).resolves.toEqual({ count: 0, posts: [] });
      expect(findMany).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });
  });

  describe('getGroupCreationMethods', () => {
    it('batches active group creation methods into one org-scoped groupBy query', async () => {
      const groupBy = vi.fn().mockResolvedValue([
        { group: 'group-1', creationMethod: 'WEB' },
        { group: 'group-2', creationMethod: 'IMPORT' },
      ]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { groupBy } } };

      const result = await repository.getGroupCreationMethods('org-1', [
        'group-1',
        'group-2',
      ]);

      expect(result).toEqual([
        { group: 'group-1', creationMethod: 'WEB' },
        { group: 'group-2', creationMethod: 'IMPORT' },
      ]);
      expect(groupBy).toHaveBeenCalledWith({
        by: ['group', 'creationMethod'],
        where: {
          organizationId: 'org-1',
          group: { in: ['group-1', 'group-2'] },
          deletedAt: null,
        },
      });
    });

    it('skips the query when no groups are supplied', async () => {
      const groupBy = vi.fn();
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { groupBy } } };

      await expect(
        repository.getGroupCreationMethods('org-1', [])
      ).resolves.toEqual([]);
      expect(groupBy).not.toHaveBeenCalled();
    });
  });

  describe('getPostsByGroupIncludingDeleted', () => {
    it('scopes to the org and includes deleted rows for idempotent retries', async () => {
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1', integration: null }]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      await repository.getPostsByGroupIncludingDeleted('org-1', 'group-1');

      expect(findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', group: 'group-1' },
        include: { integration: true },
        orderBy: { createdAt: 'asc' },
      });
    });
  });

  describe('isDeleted', () => {
    it('returns true for a soft-deleted post and false for a live one', async () => {
      const findUnique = vi
        .fn()
        .mockResolvedValueOnce({ deletedAt: new Date() })
        .mockResolvedValueOnce({ deletedAt: null });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findUnique } } };

      expect(await repository.isDeleted('post-1')).toBe(true);
      expect(await repository.isDeleted('post-2')).toBe(false);
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: 'post-2' },
        select: { deletedAt: true },
      });
    });

    it('returns true when the post is gone entirely', async () => {
      const findUnique = vi.fn().mockResolvedValue(null);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findUnique } } };

      expect(await repository.isDeleted('missing')).toBe(true);
    });
  });

  describe('changeDate', () => {
    it('atomically refuses to schedule a published or publishing row', async () => {
      const update = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeDate('org-1', 'post-1', '2030-01-01', false, 'schedule');

      expect(update).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          id: 'post-1',
          state: { notIn: ['PUBLISHED', 'PUBLISHING'] },
        },
        data: {
          publishDate: dayjs.utc('2030-01-01').toDate(),
          pausedAt: null,
          state: 'QUEUE',
          releaseId: null,
          releaseURL: null,
        },
      });
    });

    it('changes only the date for a date-only update', async () => {
      const update = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeDate('org-1', 'post-1', '2030-01-01', false, 'update');

      expect(update).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', id: 'post-1' },
        data: { publishDate: dayjs.utc('2030-01-01').toDate(), pausedAt: null },
      });
    });

    it('changes only the date for a published row even on the schedule action', async () => {
      const update = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeDate(
        'org-1',
        'post-1',
        '2030-01-01',
        false,
        'schedule',
        true
      );

      expect(update).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', id: 'post-1' },
        data: { publishDate: dayjs.utc('2030-01-01').toDate(), pausedAt: null },
      });
    });

    it('keeps the draft reset when scheduling a draft', async () => {
      const update = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeDate('org-1', 'post-1', '2030-01-01', true, 'schedule');

      expect(update).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          id: 'post-1',
          state: { notIn: ['PUBLISHED', 'PUBLISHING'] },
        },
        data: {
          publishDate: dayjs.utc('2030-01-01').toDate(),
          pausedAt: null,
          state: 'DRAFT',
          releaseId: null,
          releaseURL: null,
        },
      });
    });
  });

  describe('published update guard and metadata', () => {
    const pendingApprovalReset = {
      approvalStatus: 'pending',
      approvedById: null,
      approvedAt: null,
      clientApprovedBy: null,
      clientApprovedAt: null,
      clientChangesRequestedBy: null,
      clientChangesRequestedAt: null,
      clientChangeNote: null,
    };
    const clearedApprovalReset = {
      ...pendingApprovalReset,
      approvalStatus: null,
    };
    const expectCampaignMoveUpdates = (
      updateMany: ReturnType<typeof vi.fn>,
      campaignId: string
    ) => {
      expect(updateMany).toHaveBeenNthCalledWith(1, {
        where: {
          organizationId: 'org-1',
          group: 'group-1',
          deletedAt: null,
          state: 'DRAFT',
          OR: [{ campaignId: null }, { campaignId: { not: campaignId } }],
        },
        data: {
          campaignId,
          ...pendingApprovalReset,
        },
      });
      expect(updateMany).toHaveBeenNthCalledWith(2, {
        where: {
          organizationId: 'org-1',
          group: 'group-1',
          deletedAt: null,
          state: { not: 'DRAFT' },
          campaignId: { not: null },
          NOT: { campaignId },
        },
        data: {
          campaignId,
          ...clearedApprovalReset,
        },
      });
      expect(updateMany).toHaveBeenNthCalledWith(3, {
        where: {
          organizationId: 'org-1',
          group: 'group-1',
          deletedAt: null,
          OR: [
            { campaignId },
            { campaignId: null, state: { not: 'DRAFT' } },
          ],
        },
        data: { campaignId },
      });
      expect(updateMany).toHaveBeenCalledTimes(3);
    };

    it('checks both direct ids and every supplied group for published rows', async () => {
      const findFirst = vi.fn().mockResolvedValue({ id: 'published-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst } } };

      await expect(
        repository.hasPublishedPostForUpdate('org-1', ['post-1'], ['group-1'])
      ).resolves.toBe(true);
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          state: 'PUBLISHED',
          deletedAt: null,
          OR: [{ id: { in: ['post-1'] } }, { group: { in: ['group-1'] } }],
        },
        select: { id: true },
      });
    });

    it('updates campaign and replaces root tags in one transaction without delivery fields', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        group: 'group-1',
        campaignId: 'campaign-0',
        state: 'DRAFT',
      });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }, { id: 'post-2' }]);
      const updateMany = vi.fn();
      const deleteMany = vi.fn();
      const createMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._tagsPosts = { model: { tagsPosts: { deleteMany, createMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await expect(
        repository.updatePostMetadata('org-1', 'post-1', 'campaign-1', ['tag-1'])
      ).resolves.toEqual({ group: 'group-1', channels: 2 });

      expectCampaignMoveUpdates(updateMany, 'campaign-1');
      for (const call of updateMany.mock.calls) {
        expect(call[0].data).not.toHaveProperty('publishDate');
        expect(call[0].data).not.toHaveProperty('integrationId');
        expect(call[0].data).not.toHaveProperty('image');
      }
      expect(deleteMany).toHaveBeenCalledWith({
        where: { postId: { in: ['post-1', 'post-2'] } },
      });
      expect(createMany).toHaveBeenCalledWith({
        data: [
          { postId: 'post-1', tagId: 'tag-1' },
          { postId: 'post-2', tagId: 'tag-1' },
        ],
        skipDuplicates: true,
      });
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['campaign-a', 'DRAFT', 'a column moved from another campaign'],
      ['campaign-a', 'PUBLISHED', 'a published row moved from another campaign'],
      ['campaign-a', 'QUEUE', 'a queued row moved from another campaign'],
      ['campaign-a', 'ERROR', 'a failed row moved from another campaign'],
      ['campaign-1', 'DRAFT', 'a root already on the destination'],
      [null, 'DRAFT', 'a detached root'],
    ] as const)(
      'resets moved rows per their own state for %s (%s): %s',
      async (rootCampaignId, state) => {
        const findFirst = vi
          .fn()
          .mockResolvedValue({ group: 'group-1', campaignId: rootCampaignId, state });
        const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
        const updateMany = vi.fn();
        const transaction = vi.fn().mockResolvedValue([]);
        const repository = Object.create(PostsRepository.prototype) as PostsRepository;
        (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
        (repository as any)._transaction = { model: { $transaction: transaction } };

        await repository.updatePostMetadata('org-1', 'post-1', 'campaign-1', undefined);

        expectCampaignMoveUpdates(updateMany, 'campaign-1');
        expect(transaction).toHaveBeenCalledTimes(1);
      }
    );

    it('keeps campaign approval state for rows already on or attached to the same campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        group: 'group-1',
        campaignId: 'campaign-1',
        state: 'DRAFT',
      });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
      const updateMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await repository.updatePostMetadata('org-1', 'post-1', 'campaign-1', undefined);

      expectCampaignMoveUpdates(updateMany, 'campaign-1');
    });

    it('clears campaign approval state when metadata detaches a draft', async () => {
      const findFirst = vi.fn().mockResolvedValue({ group: 'group-1' });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
      const updateMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await repository.updatePostMetadata('org-1', 'post-1', null, undefined);

      expect(updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', group: 'group-1', deletedAt: null },
        data: {
          campaignId: null,
          approvalStatus: null,
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        },
      });
    });

    it('returns a detached draft to pending approval when metadata attaches it to a campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        group: 'group-1',
        campaignId: null,
        state: 'DRAFT',
      });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
      const updateMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await repository.updatePostMetadata('org-1', 'post-1', 'campaign-2', undefined);

      expectCampaignMoveUpdates(updateMany, 'campaign-2');
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it('returns an approved draft to pending approval when metadata moves it to another campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        group: 'group-1',
        campaignId: 'campaign-1',
        state: 'DRAFT',
      });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
      const updateMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await repository.updatePostMetadata('org-1', 'post-1', 'campaign-2', undefined);

      expectCampaignMoveUpdates(updateMany, 'campaign-2');
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it('keeps approval state when metadata saves the same campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        group: 'group-1',
        campaignId: 'campaign-1',
        state: 'DRAFT',
      });
      const findMany = vi.fn().mockResolvedValue([{ id: 'post-1' }]);
      const updateMany = vi.fn();
      const transaction = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, findMany, updateMany } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await repository.updatePostMetadata('org-1', 'post-1', 'campaign-1', undefined);

      expectCampaignMoveUpdates(updateMany, 'campaign-1');
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it('does not write metadata for a missing or foreign post', async () => {
      const findFirst = vi.fn().mockResolvedValue(null);
      const transaction = vi.fn();
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst } } };
      (repository as any)._transaction = { model: { $transaction: transaction } };

      await expect(
        repository.updatePostMetadata('org-1', 'foreign', null, [])
      ).resolves.toBeNull();
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  describe('setPostCampaign', () => {
    it('attaches a non-draft post without altering its approval state', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        campaignId: null,
        state: 'PUBLISHED',
      });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, updateMany } } };

      await repository.setPostCampaign('post-1', 'org-1', 'campaign-1');

      expect(findFirst).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        select: { campaignId: true, state: true },
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: { campaignId: 'campaign-1' },
      });
    });

    it('returns a detached draft to pending approval when attaching to a campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        campaignId: null,
        state: 'DRAFT',
      });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, updateMany } } };

      await repository.setPostCampaign('post-1', 'org-1', 'campaign-1');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: {
          campaignId: 'campaign-1',
          approvalStatus: 'pending',
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        },
      });
    });

    it('returns an approved draft to pending approval when moving it to another campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        campaignId: 'campaign-a',
        state: 'DRAFT',
      });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, updateMany } } };

      await repository.setPostCampaign('post-1', 'org-1', 'campaign-b');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: {
          campaignId: 'campaign-b',
          approvalStatus: 'pending',
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        },
      });
    });

    it.each([
      ['PUBLISHED', 'a published post'],
      ['QUEUE', 'a queued post'],
      ['ERROR', 'a failed post'],
    ] as const)(
      'clears approval state without setting pending when reassigning %s to another campaign',
      async (state) => {
        const findFirst = vi.fn().mockResolvedValue({ campaignId: 'campaign-a', state });
        const updateMany = vi.fn().mockResolvedValue({ count: 1 });
        const repository = Object.create(PostsRepository.prototype) as PostsRepository;
        (repository as any)._post = { model: { post: { findFirst, updateMany } } };

        await repository.setPostCampaign('post-1', 'org-1', 'campaign-b');

        expect(updateMany).toHaveBeenCalledWith({
          where: { id: 'post-1', organizationId: 'org-1' },
          data: {
            campaignId: 'campaign-b',
            approvalStatus: null,
            approvedById: null,
            approvedAt: null,
            clientApprovedBy: null,
            clientApprovedAt: null,
            clientChangesRequestedBy: null,
            clientChangesRequestedAt: null,
            clientChangeNote: null,
          },
        });
      }
    );

    it('keeps approval state when assigning the same campaign', async () => {
      const findFirst = vi.fn().mockResolvedValue({
        campaignId: 'campaign-1',
        state: 'DRAFT',
      });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findFirst, updateMany } } };

      await repository.setPostCampaign('post-1', 'org-1', 'campaign-1');

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: { campaignId: 'campaign-1' },
      });
    });

    it('clears campaign approval state when detaching', async () => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { updateMany } } };

      await repository.setPostCampaign('post-1', 'org-1', null);

      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: {
          campaignId: null,
          approvalStatus: null,
          approvedById: null,
          approvedAt: null,
          clientApprovedBy: null,
          clientApprovedAt: null,
          clientChangesRequestedBy: null,
          clientChangesRequestedAt: null,
          clientChangeNote: null,
        },
      });
    });
  });

  describe('searchForMissingThreeHoursPosts (2.1)', () => {
    it('only recovers posts overdue by more than 3 hours', () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      repository.searchForMissingThreeHoursPosts();

      const where = findMany.mock.calls[0][0].where;
      expect(where.pausedAt).toBeNull();
      expect(where.organization).toEqual({ pausedAt: null });
      expect(where.integrationId).toEqual({ not: null });
      expect(where.state).toBe('QUEUE');
      const upper = dayjs.utc(where.publishDate.lt);
      const lower = dayjs.utc(where.publishDate.gte);

      // A 1-minute-overdue QUEUE post is NOT within [gte, lt) — it is after the
      // now-3h upper bound, so it is excluded.
      const oneMinOverdue = dayjs.utc().subtract(1, 'minute');
      expect(oneMinOverdue.isAfter(upper)).toBe(true);

      // A 4-hour-overdue post falls inside the window and is recovered.
      const fourHoursOverdue = dayjs.utc().subtract(4, 'hour');
      expect(fourHoursOverdue.isBefore(upper)).toBe(true);
      expect(fourHoursOverdue.isAfter(lower)).toBe(true);

      // KAN-1084: the lower bound is the same 2-day floor as PUBLISHING recovery.
      // A 5-hour-overdue post is dispatched; one stranded for 3 days is not.
      const fiveHoursOverdue = dayjs.utc().subtract(5, 'hour');
      expect(fiveHoursOverdue.isAfter(lower)).toBe(true);
      expect(fiveHoursOverdue.isBefore(upper)).toBe(true);
      const threeDaysOverdue = dayjs.utc().subtract(3, 'day');
      expect(threeDaysOverdue.isBefore(lower)).toBe(true);
      expect(Math.abs(lower.diff(dayjs.utc().subtract(2, 'day'), 'minute'))).toBeLessThanOrEqual(1);
    });
  });

  describe('getUndatedDrafts', () => {
    it('scopes root undated drafts to the organization', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      await repository.getUndatedDrafts('org-1');

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: 'org-1',
            state: 'DRAFT',
            publishDate: null,
            deletedAt: null,
            parentPostId: null,
          },
        })
      );
    });

    it('derives media types and preserves repeat intervals without raw image JSON', async () => {
      const findMany = vi.fn().mockResolvedValue([
        {
          id: 'video',
          intervalInDays: 7,
          image: JSON.stringify([{ path: '/uploads/movie.mp4' }]),
        },
        {
          id: 'still',
          intervalInDays: null,
          image: JSON.stringify([{ path: '/uploads/photo.png' }]),
        },
        { id: 'empty', intervalInDays: null, image: null },
      ]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      const result = await repository.getUndatedDrafts('org-1');

      expect(findMany.mock.calls[0][0].select).toEqual(
        expect.objectContaining({ image: true, intervalInDays: true })
      );
      expect(result).toEqual([
        { id: 'video', intervalInDays: 7, mediaType: 'video' },
        { id: 'still', intervalInDays: null, mediaType: 'image' },
        { id: 'empty', intervalInDays: null, mediaType: 'none' },
      ]);
      expect(result.every((draft) => !('image' in draft))).toBe(true);
    });
  });

  describe('getComments', () => {
    it('returns only comments belonging to the requested org and post', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._comments = { model: { comments: { findMany } } };

      await repository.getComments('org-1', 'post-1');

      expect(findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-1', postId: 'post-1', deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
    });
  });

  describe('_redactSensitive (4.1a)', () => {
    it('redacts compound sensitive keys like client_secret', () => {
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      const out = (repository as any)._redactSensitive('{"client_secret":"abc"}');
      expect(out).not.toContain('abc');
      expect(out).toContain('[REDACTED]');
    });

    it('still redacts cookie and privateKey variants', () => {
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      const out = (repository as any)._redactSensitive(
        '{"cookie":"sess=1","private_key":"xyz"}'
      );
      expect(out).not.toContain('sess=1');
      expect(out).not.toContain('xyz');
    });

    it('redacts access_token query params and bearer headers', () => {
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      const out = (repository as any)._redactSensitive(
        'timeout at https://graph.threads.net/v1.0/1/threads?access_token=SECRET123 Authorization: Bearer SECRET456'
      );
      expect(out).not.toContain('SECRET123');
      expect(out).not.toContain('SECRET456');
      expect(out).toContain('access_token=[REDACTED]');
    });
  });

  describe('changeState error redaction', () => {
    it('redacts string errors and bodies in both Post.error and Errors rows', async () => {
      const update = vi.fn().mockResolvedValue({
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'threads' },
      });
      const createError = vi.fn().mockResolvedValue({});
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };
      (repository as any)._errors = { model: { errors: { create: createError } } };

      await repository.changeState(
        'post-1',
        'ERROR',
        'org-1',
        'timeout at https://graph.threads.net/v1.0/1/threads?access_token=SECRET123',
        'body ?token=SECRET456'
      );

      const storedError = update.mock.calls[0][0].data.error;
      expect(storedError).not.toContain('SECRET123');
      expect(storedError).toContain('access_token=[REDACTED]');

      const row = createError.mock.calls[0][0].data;
      expect(row.message).not.toContain('SECRET123');
      expect(row.message).toContain('access_token=[REDACTED]');
      expect(row.body).not.toContain('SECRET456');
      expect(row.body).toContain('token=[REDACTED]');
    });

    it('redacts Error objects to their message before persistence', async () => {
      const update = vi.fn().mockResolvedValue({
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'threads' },
      });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };
      (repository as any)._errors = { model: { errors: { create: vi.fn() } } };

      await repository.changeState(
        'post-1',
        'ERROR',
        'org-1',
        new Error('timeout at https://graph.threads.net/v1.0/1/threads?access_token=SECRET789'),
        []
      );

      const storedError = update.mock.calls[0][0].data.error;
      expect(storedError).toContain('timeout');
      expect(storedError).not.toContain('SECRET789');
      expect(storedError).toContain('access_token=[REDACTED]');
    });

    it('keeps already-redacted errors idempotent', async () => {
      const update = vi.fn().mockResolvedValue({
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'threads' },
      });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };
      (repository as any)._errors = { model: { errors: { create: vi.fn() } } };
      const already =
        'Outbound request to https://graph.threads.net/v1.0/1/threads?access_token=[REDACTED] timed out';

      await repository.changeState(
        'post-1',
        'ERROR',
        'org-1',
        new Error(already),
        []
      );

      expect(update.mock.calls[0][0].data.error).toBe(already);
      expect(update.mock.calls[0][0].data.error).not.toContain('[REDACTED]]');
    });
  });

  describe('createPopularPosts', () => {
    it('persists the supplied popular post fields', async () => {
      const create = vi.fn().mockResolvedValue({ id: 'popular-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._popularPosts = {
        model: {
          popularPosts: { create },
        },
      };

      await repository.createPopularPosts({
        category: 'growth',
        topic: 'launch',
        content: 'Ship the update',
        hook: 'New feature',
      });

      expect(create).toHaveBeenCalledWith({
        data: {
          category: 'growth',
          topic: 'launch',
          content: 'Ship the update',
          hook: 'New feature',
        },
      });
    });
  });

  describe('createOrUpdatePost tag lookup (I4c)', () => {
    it('excludes soft-deleted tags via deletedAt: null', async () => {
      const upsert = vi.fn().mockResolvedValue({ id: 'post-1' });
      const tagsDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
      const tagsFindMany = vi.fn().mockResolvedValue([{ id: 'tag-1' }]);
      const postUpdate = vi.fn().mockResolvedValue({ id: 'post-1' });

      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { upsert, update: postUpdate } } };
      (repository as any)._tagsPosts = {
        model: { tagsPosts: { deleteMany: tagsDeleteMany } },
      };
      (repository as any)._tags = { model: { tags: { findMany: tagsFindMany } } };
      (repository as any)._transaction = {
        model: {
          $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) =>
            cb({
              post: (repository as any)._post.model.post,
              tagsPosts: (repository as any)._tagsPosts.model.tagsPosts,
              tags: (repository as any)._tags.model.tags,
            })
          ),
        },
      };

      await repository.createOrUpdatePosts(
        'schedule',
        'org-1',
        new Date().toISOString(),
        [
          {
            integration: { id: 'int-1' },
            settings: {},
            value: [{ id: 'post-1', content: 'hello', image: [] }],
          } as any,
        ],
        [{ value: 'launch', label: 'launch' }],
        'manual' as any
      );

      expect(tagsFindMany).toHaveBeenCalledTimes(1);
      const where = tagsFindMany.mock.calls[0][0].where;
      expect(where.deletedAt).toBeNull();
      expect(where.orgId).toBe('org-1');

      expect(tagsDeleteMany).toHaveBeenCalledWith({
        where: {
          post: {
            id: 'post-1',
            organizationId: 'org-1',
          },
        },
      });
      expect(postUpdate).toHaveBeenCalledWith({
        where: {
          id: 'post-1',
          organizationId: 'org-1',
        },
        data: {
          tags: {
            createMany: {
              data: [{ tagId: 'tag-1' }],
            },
          },
        },
      });
    });
    it('org-qualifies campaign and brand relation connects', async () => {
      const upsert = vi.fn().mockResolvedValue({ id: 'post-1' });
      const tagsDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { upsert } } };
      (repository as any)._tagsPosts = {
        model: { tagsPosts: { deleteMany: tagsDeleteMany } },
      };

      await repository.createOrUpdatePost(
        'schedule',
        'org-1',
        '2030-01-01T00:00:00.000Z',
        {
          integration: { id: 'int-1' },
          settings: {},
          value: [{ content: 'hello', image: [] }],
        } as any,
        [],
        'WEB' as any,
        7,
        'campaign-1',
        'brand-1'
      );

      expect(upsert.mock.calls[0][0].create.campaign).toEqual({
        connect: { id: 'campaign-1', organizationId: 'org-1' },
      });
      expect(upsert.mock.calls[0][0].create.brand).toEqual({
        connect: { id: 'brand-1', organizationId: 'org-1' },
      });
    });
  });
});

describe('1.1 / 1.3 / 1.4 — dashboard repository queries', () => {
  it('getFailedPosts filters to live ERROR root posts within the window', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    const since = new Date('2026-06-04T00:00:00.000Z');
    await repository.getFailedPosts('org-1', since, 10);

    const args = findMany.mock.calls[0][0];
    expect(args.where.state).toBe('ERROR');
    expect(args.where.deletedAt).toBeNull();
    expect(args.where.parentPostId).toBeNull();
    expect(args.where.updatedAt.gte).toBe(since);
    expect(args.orderBy).toEqual({ updatedAt: 'desc' });
    expect(args.take).toBe(10);
    expect(args.select.integration.select).not.toHaveProperty('token');
  });

  it('getPendingApprovalPosts includes campaign drafts with no stored approval status', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    await repository.getPendingApprovalPosts('org-1', 5);

    const args = findMany.mock.calls[0][0];
    expect(args.where.state).toBe('DRAFT');
    expect(args.where.AND).toContainEqual({
      campaignId: { not: null },
      OR: [
        { approvalStatus: 'pending' },
        { approvalStatus: null },
      ],
    });
    expect(args.where.deletedAt).toBeNull();
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
    expect(args.select.campaign).toBeDefined();
  });

  it('getPendingApprovalPostCount uses the same pending filter', async () => {
    const count = vi.fn().mockResolvedValue(0);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { count } } };

    await repository.getPendingApprovalPostCount('org-1');

    expect(count.mock.calls[0][0].where).toEqual(
      expect.objectContaining({
        organizationId: 'org-1',
        state: 'DRAFT',
        AND: expect.arrayContaining([
          {
            campaignId: { not: null },
            OR: [
              { approvalStatus: 'pending' },
              { approvalStatus: null },
            ],
          },
        ]),
      })
    );
  });

  it('excludes drafts attached to soft-deleted campaigns from pending approval queries', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany, count } } };

    await repository.getPendingApprovalPosts('org-1', 5);
    await repository.getPendingApprovalPostCount('org-1');

    for (const query of [findMany, count]) {
      const where = query.mock.calls[0][0].where;
      expect(where.AND).toContainEqual({
        OR: [
          { campaignId: null },
          { campaign: { deletedAt: null, organizationId: 'org-1' } },
        ],
      });
    }
  });

  it.each([
    {
      name: 'getDraftPostCount',
      operation: 'count',
      call: (repository: PostsRepository) => repository.getDraftPostCount('org-1'),
    },
    {
      name: 'getPendingApprovalPosts',
      operation: 'findMany',
      call: (repository: PostsRepository) =>
        repository.getPendingApprovalPosts('org-1', 5),
    },
    {
      name: 'getPendingApprovalPostCount',
      operation: 'count',
      call: (repository: PostsRepository) =>
        repository.getPendingApprovalPostCount('org-1'),
    },
    {
      name: 'getCampaignDrafts',
      operation: 'findMany',
      call: (repository: PostsRepository) =>
        repository.getCampaignDrafts('campaign-1', 'org-1'),
    },
    {
      name: 'getCampaignPosts',
      operation: 'findMany',
      call: (repository: PostsRepository) =>
        repository.getCampaignPosts('campaign-1', 'org-1'),
    },
  ])('$name admits channel-less drafts but excludes deleted channels', async ({
    operation,
    call,
  }) => {
    const query = vi.fn().mockResolvedValue(operation === 'count' ? 0 : []);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = {
      model: { post: { [operation]: query } },
    };

    await call(repository);

    const where = query.mock.calls[0][0].where;
    const orClauses: unknown[][] = [
      ...(Array.isArray(where.OR) ? [where.OR] : []),
      ...(Array.isArray(where.AND)
        ? where.AND.flatMap((clause: { OR?: unknown[] }) =>
            Array.isArray(clause.OR) ? [clause.OR] : []
          )
        : []),
    ];

    expect(where).toEqual(expect.objectContaining({ organizationId: 'org-1' }));
    expect(orClauses).toContainEqual([
      { integrationId: null },
      {
        integration: { deletedAt: null, organizationId: 'org-1' },
      },
    ]);
  });

  it('getCampaignDrafts loads follow-ups by thread group, not campaignId', async () => {
    const root = {
      id: 'root-1',
      group: 'group-1',
      parentPostId: null,
      campaignId: 'campaign-1',
    };
    const followUp = {
      id: 'child-1',
      group: 'group-1',
      parentPostId: 'root-1',
      campaignId: null,
    };
    const findMany = vi.fn().mockResolvedValueOnce([root]).mockResolvedValueOnce([followUp]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    const result = await repository.getCampaignDrafts('campaign-1', 'org-1');

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0][0].where).toEqual(
      expect.objectContaining({
        campaignId: 'campaign-1',
        organizationId: 'org-1',
        parentPostId: null,
      })
    );
    expect(findMany.mock.calls[1][0].where).toEqual({
      organizationId: 'org-1',
      deletedAt: null,
      parentPostId: { not: null },
      group: { in: ['group-1'] },
    });
    expect(findMany.mock.calls[1][0].where).not.toHaveProperty('campaignId');
    expect(result).toEqual([root, followUp]);
  });

  it('getCampaignDrafts stops after the roots query when there are no roots', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    await repository.getCampaignDrafts('campaign-1', 'org-1');

    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('getPostsList keeps drafts visible after their publish date', async () => {
    const pastDraft = {
      id: 'past-draft',
      content: 'Still a draft',
      publishDate: dayjs.utc().subtract(1, 'day').toDate(),
    };
    const findMany = vi.fn().mockResolvedValue([pastDraft]);
    const count = vi.fn().mockResolvedValue(1);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany, count } } };

    const result = await repository.getPostsList('org-1', { state: 'draft' } as any);

    expect(findMany.mock.calls[0][0].where.state).toBe('DRAFT');
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('publishDate');
    expect(count.mock.calls[0][0].where).not.toHaveProperty('publishDate');
    expect(findMany.mock.calls[0][0].orderBy).toEqual({ publishDate: 'desc' });
    expect(result.posts).toEqual([pastDraft]);
  });

  it('getPostsList keeps scheduled posts restricted to upcoming dates', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany, count } } };

    await repository.getPostsList('org-1', { state: 'scheduled' } as any);

    expect(findMany.mock.calls[0][0].where.publishDate.gte).toBeInstanceOf(Date);
    expect(findMany.mock.calls[0][0].orderBy).toEqual({ publishDate: 'asc' });
  });

  it('getPostsList returns past rows in the all-states view, newest first', async () => {
    const pastPost = {
      id: 'past-published',
      content: 'Published last week',
      publishDate: dayjs.utc().subtract(7, 'day').toDate(),
    };
    const findMany = vi.fn().mockResolvedValue([pastPost]);
    const count = vi.fn().mockResolvedValue(1);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany, count } } };

    const result = await repository.getPostsList('org-1', { state: 'all' } as any);

    expect(findMany.mock.calls[0][0].where.state.in).toEqual([
      'QUEUE',
      'DRAFT',
      'PUBLISHED',
      'ERROR',
    ]);
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('publishDate');
    expect(count.mock.calls[0][0].where).not.toHaveProperty('publishDate');
    expect(findMany.mock.calls[0][0].orderBy).toEqual({ publishDate: 'desc' });
    expect(result.posts).toEqual([pastPost]);
  });

  it('getScheduledPostDates selects only publishDate in the window', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    const from = new Date('2026-06-11T00:00:00.000Z');
    const to = new Date('2026-06-17T23:59:59.999Z');
    await repository.getScheduledPostDates('org-1', from, to);

    const args = findMany.mock.calls[0][0];
    expect(args.where.state).toBe('QUEUE');
    expect(args.where.publishDate.gte).toBe(from);
    expect(args.where.publishDate.lte).toBe(to);
    expect(args.select).toEqual({ publishDate: true });
  });

  describe('getAvailablePostingDates', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('checks occupancy only for selected channels and removes occupied slots', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      const first = new Date('2026-06-01T01:20:00.000Z');
      const second = new Date('2026-06-01T06:10:00.000Z');
      const findMany = vi.fn().mockResolvedValue([{ publishDate: first }]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      const result = await repository.getAvailablePostingDates(
        'org-1',
        [first, second],
        ['int-1']
      );

      expect(findMany).toHaveBeenCalledWith({
        where: {
          deletedAt: null,
          organizationId: 'org-1',
          integrationId: { in: ['int-1'] },
          publishDate: { in: [first, second] },
        },
        select: { publishDate: true },
      });
      expect(result).toEqual([second]);
    });

    it('does not query when there are no candidates', async () => {
      const findMany = vi.fn();
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      expect(await repository.getAvailablePostingDates('org-1', [])).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    });
  });

  it('countExistingPostsByIds scopes budget edit detection to live org posts', async () => {
    const count = vi.fn().mockResolvedValue(2);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { count } } };

    await expect(
      repository.countExistingPostsByIds('org-1', ['post-1', 'post-2']),
    ).resolves.toBe(2);
    expect(count).toHaveBeenCalledWith({
      where: {
        id: { in: ['post-1', 'post-2'] },
        organizationId: 'org-1',
        deletedAt: null,
        state: { in: ['QUEUE', 'PUBLISHED'] },
      },
    });
  });

  describe('getPosts calendar payload (thumb)', () => {
    const basePost = {
      id: 'post-1',
      content: 'hello',
      publishDate: new Date('2026-06-10T12:00:00.000Z'),
      intervalInDays: null,
      settings: null,
      tags: [],
      integration: { id: 'int-1' },
    };
    const query = {
      startDate: '2026-06-01T00:00:00.000Z',
      endDate: '2026-06-30T00:00:00.000Z',
    } as any;

    function repoWith(rows: any[]) {
      const findMany = vi.fn().mockResolvedValue(rows);
      const repository = Object.create(
        PostsRepository.prototype
      ) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };
      return repository;
    }

    it('does not expand a malformed fractional interval', async () => {
      const repository = repoWith([{ ...basePost, intervalInDays: 1.5 }]);

      const posts = await repository.getPosts('org-1', query);

      expect(posts).toHaveLength(1);
      expect(posts[0].publishDate).toEqual(basePost.publishDate);
    });

    it.each([0, -1])('does not loop on a non-positive stored interval (%s days)', async (intervalInDays) => {
      const repository = repoWith([{ ...basePost, intervalInDays }]);

      const posts = await repository.getPosts('org-1', query);

      expect(posts).toHaveLength(1);
      expect(posts[0].publishDate).toEqual(basePost.publishDate);
    });

    it('expands only occurrences inside the requested window', async () => {
      const publishDate = new Date('2026-01-01T09:00:00.000Z');
      const repository = repoWith([{ ...basePost, publishDate, intervalInDays: 1 }]);

      const posts = await repository.getPosts('org-1', {
        startDate: '2026-06-01T00:00:00.000Z',
        endDate: '2026-06-07T23:59:59.999Z',
      } as any);

      expect(posts.map((post: any) => post.publishDate.toISOString())).toEqual(
        Array.from({ length: 7 }, (_, index) =>
          new Date(Date.UTC(2026, 5, index + 1, 9)).toISOString()
        )
      );
      expect(posts.every((post: any) => post.actualDate === publishDate)).toBe(true);
    });

    it('retains occurrences exactly on the start and end boundaries', async () => {
      const repository = repoWith([
        {
          ...basePost,
          publishDate: new Date('2026-01-01T09:00:00.000Z'),
          intervalInDays: 7,
        },
      ]);

      const posts = await repository.getPosts('org-1', {
        startDate: '2026-01-08T09:00:00.000Z',
        endDate: '2026-01-22T09:00:00.000Z',
      } as any);

      expect(posts.map((post: any) => post.publishDate.toISOString())).toEqual([
        '2026-01-08T09:00:00.000Z',
        '2026-01-15T09:00:00.000Z',
        '2026-01-22T09:00:00.000Z',
      ]);
    });

    it('preserves a recurring series that begins inside the requested window', async () => {
      const repository = repoWith([{ ...basePost, intervalInDays: 7 }]);

      const posts = await repository.getPosts('org-1', query);

      expect(posts.map((post: any) => post.publishDate.toISOString())).toEqual([
        '2026-06-10T12:00:00.000Z',
        '2026-06-17T12:00:00.000Z',
        '2026-06-24T12:00:00.000Z',
      ]);
    });

    it('derives a lean thumb (first path + count) and strips the raw image JSON', async () => {
      const repository = repoWith([
        {
          ...basePost,
          image: JSON.stringify([
            { id: 'm1', path: '/uploads/a.png' },
            { id: 'm2', path: '/uploads/b.png' },
          ]),
        },
      ]);

      const posts = await repository.getPosts('org-1', query);

      expect(posts[0].thumb).toEqual({ path: '/uploads/a.png', count: 2 });
      expect(posts[0].mediaType).toBe('image');
      expect(posts[0]).not.toHaveProperty('image');
      expect(posts[0]).not.toHaveProperty('settings');
    });

    it('keeps dated channel-less drafts visible in the calendar query', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      await repository.getPosts('org-1', query);

      expect(findMany.mock.calls[0][0].take).toBe(1000);
      const clauses = findMany.mock.calls[0][0].where.AND;
      expect(clauses).toContainEqual({ publishDate: { not: null } });
      expect(clauses).toContainEqual({
        OR: [
          {
            integration: { deletedAt: null, organizationId: 'org-1' },
          },
          { state: 'DRAFT', integration: null },
        ],
      });
    });

    it('includes only the campaign colour and flattens it onto each post', async () => {
      const findMany = vi.fn().mockResolvedValue([
        { ...basePost, campaign: { color: '#e5484d', deletedAt: null } },
        { ...basePost, id: 'post-2', campaign: null },
        {
          ...basePost,
          id: 'post-3',
          campaign: { color: '#30a46c', deletedAt: new Date() },
        },
      ]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      const posts = await repository.getPosts('org-1', query);

      expect(findMany.mock.calls[0][0].select.campaign).toEqual({
        select: { color: true, deletedAt: true },
      });
      expect(posts.map((post: any) => post.campaignColor)).toEqual([
        '#e5484d',
        null,
        null,
      ]);
      expect(posts[0]).not.toHaveProperty('campaign');
    });

    it('loads a complete public window with stable post-expansion ordering', async () => {
      const findMany = vi.fn().mockResolvedValue([
        {
          ...basePost,
          id: 'recurring',
          publishDate: new Date('2026-06-01T12:00:00.000Z'),
          intervalInDays: 7,
        },
        {
          ...basePost,
          id: 'ordinary',
          publishDate: new Date('2026-06-10T12:00:00.000Z'),
        },
      ]);
      const candidateQuery = vi.fn().mockResolvedValue([
        {
          id: 'recurring',
          firstOccurrence: new Date('2026-06-08T12:00:00.000Z'),
        },
        {
          id: 'ordinary',
          firstOccurrence: new Date('2026-06-10T12:00:00.000Z'),
        },
      ]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };
      (repository as any)._queryPublicPostCandidates = candidateQuery;

      const posts = await repository.getPosts(
        'org-1',
        {
          startDate: '2026-06-08T00:00:00.000Z',
          endDate: '2026-06-30T00:00:00.000Z',
        } as any,
        undefined,
        { complete: true },
      );

      expect(candidateQuery).toHaveBeenCalledTimes(1);
      expect(candidateQuery.mock.calls[0][5]).toBe(101);
      expect(findMany.mock.calls[0][0].where.id.in).toEqual([
        'recurring',
        'ordinary',
      ]);
      expect(posts.map((post: any) => [post.id, post.publishDate.toISOString()])).toEqual([
        ['recurring', '2026-06-08T12:00:00.000Z'],
        ['ordinary', '2026-06-10T12:00:00.000Z'],
        ['recurring', '2026-06-15T12:00:00.000Z'],
        ['recurring', '2026-06-22T12:00:00.000Z'],
        ['recurring', '2026-06-29T12:00:00.000Z'],
      ]);
    });

    it('returns a null thumb when there is no usable media path', async () => {
      const repository = repoWith([
        { ...basePost, image: null },
        { ...basePost, id: 'post-2', image: 'not-json' },
        { ...basePost, id: 'post-3', image: JSON.stringify([]) },
        {
          ...basePost,
          id: 'post-4',
          image: JSON.stringify([{ id: 'm1' }]),
        },
      ]);

      const posts = await repository.getPosts('org-1', query);

      expect(posts.map((p: any) => p.thumb)).toEqual([null, null, null, null]);
    });
  });

  describe('getRecurringPublishedPosts (KAN-635)', () => {
    it('selects only published rows with a positive interval', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      await repository.getRecurringPublishedPosts('org-1');

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org-1',
            state: 'PUBLISHED',
            intervalInDays: { gt: 0 },
          }),
        })
      );
    });
  });

  describe('updateReleaseId', () => {
    it('returns a 400 when the release id is already linked to another post', async () => {
      const duplicateError = new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`integrationId`,`releaseId`)',
        { code: 'P2002', clientVersion: 'x' }
      );
      const update = vi.fn().mockRejectedValue(duplicateError);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await expect(repository.updateReleaseId('post-1', 'org-1', 'release-taken')).rejects.toThrow(
        new BadRequestException('This platform post is already linked to another post'),
      );
      expect(update).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1', releaseId: 'missing' },
        data: { releaseId: 'release-taken' },
      });
    });

    it('re-throws non-unique errors unchanged', async () => {
      const otherError = new Error('database exploded');
      const update = vi.fn().mockRejectedValue(otherError);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await expect(repository.updateReleaseId('post-1', 'org-1', 'release-2')).rejects.toThrow(
        otherError,
      );
    });
  });

  describe('date string parsing (KAN-272)', () => {
    it('createOrUpdatePost treats zone-less strings as UTC wall time', async () => {
      const upsert = vi.fn().mockResolvedValue({ id: 'post-1', state: 'QUEUE', integration: { id: 'int-1' } });
      const tagsDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { upsert } } };
      (repository as any)._tagsPosts = {
        model: { tagsPosts: { deleteMany: tagsDeleteMany } },
      };
      (repository as any)._transaction = {
        model: {
          $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) =>
            cb({
              post: (repository as any)._post.model.post,
              tagsPosts: (repository as any)._tagsPosts.model.tagsPosts,
              tags: {},
            })
          ),
        },
      };

      await repository.createOrUpdatePosts(
        'schedule',
        'org-1',
        '2026-08-28T16:00:00',
        [
          {
            integration: { id: 'int-1' },
            settings: {},
            value: [{ content: 'hello', image: [] }],
          } as any,
        ],
        [],
        'manual' as any
      );

      const createData = upsert.mock.calls[0][0].create;
      expect(createData.publishDate.toISOString()).toBe('2026-08-28T16:00:00.000Z');
    });

    it('changeDate treats zone-less strings as UTC wall time', async () => {
      const update = vi.fn().mockResolvedValue({ id: 'post-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeDate('org-1', 'post-1', '2026-08-28T16:00:00', 'schedule');

      const data = update.mock.calls[0][0].data;
      expect(data.publishDate.toISOString()).toBe('2026-08-28T16:00:00.000Z');
    });

    it('getOldPosts treats zone-less strings as UTC wall time', async () => {
      const findMany = vi.fn().mockResolvedValue([]);
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { findMany } } };

      await repository.getOldPosts('org-1', '2026-08-28T16:00:00');

      const where = findMany.mock.calls[0][0].where;
      expect(where.publishDate.lte.toISOString()).toBe('2026-08-28T16:00:00.000Z');
    });

    it('changeHeldRepeatDate treats zone-less strings as UTC wall time', async () => {
      const update = vi.fn().mockResolvedValue({ id: 'post-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.changeHeldRepeatDate('org-1', 'post-1', '2026-08-28T16:00:00');

      const data = update.mock.calls[0][0].data;
      expect(data.publishDate.toISOString()).toBe('2026-08-28T16:00:00.000Z');
    });
  });
});

describe('group date changes', () => {
  it('loads only org-scoped, live thread roots without credentials', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    await repository.getPostRootsByGroup('org-1', 'group-1');

    expect(findMany).toHaveBeenCalledWith({
      where: {
        group: 'group-1',
        organizationId: 'org-1',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        state: true,
        publishDate: true,
        integrationId: true,
        // KAN-472: changeGroupDate refuses imported roots, so it needs this.
        creationMethod: true,
        integration: {
          select: { providerIdentifier: true, providerVersion: true },
        },
      },
    });
  });

  it('updates every root in one transaction with per-row draft semantics', async () => {
    const update = vi.fn().mockImplementation(async ({ where }) => ({ id: where.id }));
    const $transaction = vi.fn(async (callback) => callback({ post: { update } }));
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._transaction = { model: { $transaction } };

    const result = await repository.changeGroupDate(
      'org-1',
      [
        { id: 'p1', state: 'QUEUE' },
        { id: 'p2', state: 'DRAFT' },
      ],
      '2030-01-01T10:00:00.000Z',
      'schedule'
    );

    expect($transaction).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[0][0].data.state).toBe('QUEUE');
    expect(update.mock.calls[1][0].data.state).toBe('DRAFT');
    expect(update.mock.calls[0][0].data.releaseId).toBeNull();
    expect(update.mock.calls[0][0].data.releaseURL).toBeNull();
    expect(update.mock.calls[0][0].data.pausedAt).toBeNull();
    // Atomic write-time guard: a root claimed by a publish run after the
    // service read must not be re-queued (P2025 rolls back the transaction).
    expect(update.mock.calls[0][0].where.state).toEqual({
      notIn: ['PUBLISHED', 'PUBLISHING'],
    });
    expect(result.map((post) => post.id)).toEqual(['p1', 'p2']);
  });

  it('parses the client UTC timestamp as UTC regardless of server timezone', async () => {
    const update = vi.fn().mockResolvedValue({ id: 'p1' });
    const $transaction = vi.fn(async (callback) => callback({ post: { update } }));
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._transaction = { model: { $transaction } };

    // Simulate a Los Angeles host. Assigning `process.env.TZ` would be a no-op
    // in a Vitest worker thread, so the local-time parse this guards against
    // would silently keep passing on a UTC CI host.
    vi.stubGlobal('Date', createHostDate('America/Los_Angeles'));
    try {
      // The calendar sends `targetDate.utc().format(...)` without a zone
      // suffix; it must not be reinterpreted as server-local time.
      await repository.changeGroupDate(
        'org-1',
        [{ id: 'p1', state: 'QUEUE' }],
        '2030-01-01T10:00:00',
        'schedule'
      );
    } finally {
      vi.unstubAllGlobals();
    }

    expect(update.mock.calls[0][0].data.publishDate.toISOString()).toBe(
      '2030-01-01T10:00:00.000Z'
    );
  });

  it('changes only the date for update actions', async () => {
    const update = vi.fn().mockResolvedValue({ id: 'p1' });
    const $transaction = vi.fn(async (callback) => callback({ post: { update } }));
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._transaction = { model: { $transaction } };

    await repository.changeGroupDate(
      'org-1',
      [{ id: 'p1', state: 'PUBLISHED' }],
      '2030-01-01T10:00:00.000Z',
      'update'
    );

    expect(update.mock.calls[0][0].data).toEqual({
      publishDate: new Date('2030-01-01T10:00:00.000Z'),
      pausedAt: null,
    });
    expect(update.mock.calls[0][0].where.state).toBeUndefined();
  });

  describe('updatePost', () => {
    it('persists every additional release alongside the primary release', async () => {
      const update = vi.fn().mockResolvedValue({ id: 'post-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.updatePost(
        'post-1',
        'final-story',
        'https://facebook.com/stories/final-story',
        'org-1',
        undefined,
        [
          {
            postId: 'earlier-story',
            releaseURL: 'https://facebook.com/stories/earlier-story',
          },
        ]
      );

      expect(update).toHaveBeenCalledWith({
        where: { id: 'post-1', organizationId: 'org-1' },
        data: {
          state: 'PUBLISHED',
          releaseId: 'final-story',
          releaseURL: 'https://facebook.com/stories/final-story',
          additionalReleases: [
            {
              postId: 'earlier-story',
              releaseURL: 'https://facebook.com/stories/earlier-story',
            },
          ],
        },
      });
    });

    it('clears previously stored additional releases for a single-release publish', async () => {
      const update = vi.fn().mockResolvedValue({ id: 'post-1' });
      const repository = Object.create(PostsRepository.prototype) as PostsRepository;
      (repository as any)._post = { model: { post: { update } } };

      await repository.updatePost('post-1', 'only-post', 'https://x.com/1', 'org-1');

      expect(update.mock.calls[0][0].data.additionalReleases).toEqual(
        Prisma.DbNull
      );
    });
  });
});

describe('getRecurringPublishedPosts', () => {
  it('selects recurring series integration ids for pause channel counts', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._post = { model: { post: { findMany } } };

    await repository.getRecurringPublishedPosts('org-1');

    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        state: 'PUBLISHED',
        intervalInDays: { gt: 0 },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        publishDate: true,
        intervalInDays: true,
        integrationId: true,
        integration: {
          select: { providerIdentifier: true, providerVersion: true },
        },
      },
    });
  });
});

describe('PostsRepository.deleteImportedPostsByGroup', () => {
  const makeRepository = () => {
    const tx = {
      post: {
        findMany: vi.fn().mockResolvedValue([{ id: 'imported-1' }, { id: 'imported-2' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      comments: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      errors: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      tagsPosts: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const $transaction = vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx));
    const repository = Object.create(PostsRepository.prototype) as PostsRepository;
    (repository as any)._transaction = { model: { $transaction } };
    return { repository, tx };
  };

  it('hard-deletes only imported rows in the group and clears non-cascading dependents first', async () => {
    const { repository, tx } = makeRepository();

    await expect(repository.deleteImportedPostsByGroup('org-1', 'group-1')).resolves.toEqual({
      count: 2,
      ids: ['imported-1', 'imported-2'],
    });

    expect(tx.post.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        group: 'group-1',
        creationMethod: CreationMethod.IMPORT,
      },
      select: { id: true },
    });
    const ids = { in: ['imported-1', 'imported-2'] };
    expect(tx.comments.deleteMany).toHaveBeenCalledWith({ where: { postId: ids } });
    expect(tx.errors.deleteMany).toHaveBeenCalledWith({ where: { postId: ids } });
    expect(tx.tagsPosts.deleteMany).toHaveBeenCalledWith({ where: { postId: ids } });
    expect(tx.post.deleteMany).toHaveBeenCalledWith({ where: { id: ids } });
    // Dependents must go before the post row, otherwise FK Restrict blocks it.
    expect(tx.comments.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.post.deleteMany.mock.invocationCallOrder[0]
    );
  });

  it('is a no-op when the group has no imported rows', async () => {
    const { repository, tx } = makeRepository();
    tx.post.findMany.mockResolvedValue([]);

    await expect(repository.deleteImportedPostsByGroup('org-1', 'group-1')).resolves.toEqual({
      count: 0,
      ids: [],
    });
    expect(tx.comments.deleteMany).not.toHaveBeenCalled();
    expect(tx.errors.deleteMany).not.toHaveBeenCalled();
    expect(tx.tagsPosts.deleteMany).not.toHaveBeenCalled();
    expect(tx.post.deleteMany).not.toHaveBeenCalled();
  });
});
