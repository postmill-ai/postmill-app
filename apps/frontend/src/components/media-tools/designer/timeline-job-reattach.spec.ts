import { describe, expect, it } from 'vitest';
import {
  clipSourceFingerprint,
  parseTimelineDesignTarget,
  planTimelineReattach,
  timelineTargetSourceFields,
  timelineTargetSourceMatches,
  type TimelineJobRow,
} from './timeline-job-reattach';

const job = (over: Partial<TimelineJobRow> = {}): TimelineJobRow => ({
  id: 'job-1',
  operation: 'video',
  status: 'pending',
  designId: 'design-a',
  designTarget: null,
  ...over,
});

describe('planTimelineReattach', () => {
  it('ignores jobs owned by another design', () => {
    expect(
      planTimelineReattach(
        [job({ id: 'a', designId: 'design-a' }), job({ id: 'b', designId: 'design-b' })],
        'design-b'
      )
    ).toEqual([{ jobId: 'b', mode: 'insert', type: 'video' }]);
  });

  it('ignores jobs with no design id (dashboard, API and legacy jobs)', () => {
    expect(planTimelineReattach([job({ designId: null })], 'design-a')).toEqual([]);
  });

  it('refuses to plan without an open design id', () => {
    expect(planTimelineReattach([job()], null)).toEqual([]);
    expect(planTimelineReattach([job()], undefined)).toEqual([]);
  });

  it('only resumes pending or processing jobs', () => {
    const plans = planTimelineReattach(
      [
        job({ id: 'pending', status: 'pending' }),
        job({ id: 'processing', status: 'processing' }),
        job({ id: 'done', status: 'completed' }),
        job({ id: 'failed', status: 'failed' }),
      ],
      'design-a'
    );
    expect(plans.map((plan) => plan.jobId)).toEqual(['pending', 'processing']);
  });

  it('maps insert-generation operations to a clip type', () => {
    const plans = planTimelineReattach(
      [
        job({ id: 'video', operation: 'video' }),
        job({ id: 'audio', operation: 'audio' }),
        job({ id: 'slide', operation: 'slide' }),
        job({ id: 'unknown', operation: 'design-export' }),
      ],
      'design-a'
    );
    expect(plans).toEqual([
      { jobId: 'video', mode: 'insert', type: 'video' },
      { jobId: 'audio', mode: 'insert', type: 'audio' },
      { jobId: 'slide', mode: 'insert', type: 'video' },
    ]);
  });

  it('resumes target jobs into their original clip instead of inserting', () => {
    const target = {
      kind: 'clip' as const,
      outputIndex: 0,
      trackId: 'track-1',
      clipId: 'clip-1',
    };
    expect(
      planTimelineReattach([job({ id: 'upscale', operation: 'video-upscale', designTarget: target })], 'design-a')
    ).toEqual([{ jobId: 'upscale', mode: 'target', target }]);
  });

  it('keeps segment semantics for segment transforms', () => {
    const target = {
      kind: 'segment' as const,
      outputIndex: 1,
      trackId: 'track-2',
      clipId: 'clip-2',
    };
    expect(
      planTimelineReattach([job({ id: 'segment', operation: 'video', designTarget: target })], 'design-a')
    ).toEqual([{ jobId: 'segment', mode: 'target', target }]);
  });

  it('does not insert a target job whose target is malformed', () => {
    expect(
      planTimelineReattach([job({ designTarget: { kind: 'clip', outputIndex: 0 } })], 'design-a')
    ).toEqual([]);
  });

  it('deduplicates a job that appears in both status queries', () => {
    expect(
      planTimelineReattach([job({ id: 'dupe' }), job({ id: 'dupe' })], 'design-a')
    ).toHaveLength(1);
  });

  it('only resumes the newest transform when older and newer jobs share a target', () => {
    const target = {
      kind: 'clip' as const,
      outputIndex: 0,
      trackId: 'track-1',
      clipId: 'clip-1',
    };
    expect(
      planTimelineReattach(
        [
          job({
            id: 'older',
            operation: 'video-upscale',
            status: 'processing',
            designTarget: target,
            createdAt: '2026-12-12T09:00:00.000Z',
          }),
          job({
            id: 'newer',
            operation: 'video-bg',
            status: 'pending',
            designTarget: target,
            createdAt: '2026-12-12T09:05:00.000Z',
          }),
        ],
        'design-a'
      )
    ).toEqual([{ jobId: 'newer', mode: 'target', target }]);
  });
});

describe('parseTimelineDesignTarget', () => {
  it('accepts only fully-formed clip targets', () => {
    expect(
      parseTimelineDesignTarget({
        kind: 'clip',
        outputIndex: 2,
        trackId: 'track-1',
        clipId: 'clip-1',
      })
    ).toEqual({
      kind: 'clip',
      outputIndex: 2,
      trackId: 'track-1',
      clipId: 'clip-1',
    });
  });

  it('preserves the recorded source identity fields', () => {
    const target = {
      kind: 'clip' as const,
      outputIndex: 2,
      trackId: 'track-1',
      clipId: 'clip-1',
      ...timelineTargetSourceFields({ src: '/old.mp4', fileId: 'file-1' }),
    };
    expect(parseTimelineDesignTarget(target)).toEqual(target);
    expect(target.sourceFingerprint).toBe(
      clipSourceFingerprint({ src: '/old.mp4', fileId: 'file-1' })
    );
  });

  it('rejects malformed values without throwing', () => {
    expect(parseTimelineDesignTarget(null)).toBeNull();
    expect(parseTimelineDesignTarget('clip')).toBeNull();
    expect(parseTimelineDesignTarget({ kind: 'insert', outputIndex: 0, trackId: 't', clipId: 'c' })).toBeNull();
    expect(parseTimelineDesignTarget({ kind: 'clip', outputIndex: -1, trackId: 't', clipId: 'c' })).toBeNull();
    expect(parseTimelineDesignTarget({ kind: 'clip', outputIndex: 0, trackId: '', clipId: 'c' })).toBeNull();
    expect(
      parseTimelineDesignTarget({
        kind: 'clip',
        outputIndex: 0,
        trackId: 't',
        clipId: 'c',
        sourceFingerprint: '',
      })
    ).toBeNull();
    expect(
      parseTimelineDesignTarget({
        kind: 'clip',
        outputIndex: 0,
        trackId: 't',
        clipId: 'c',
        sourceSrc: 42,
      })
    ).toBeNull();
  });
});

describe('timelineTargetSourceMatches', () => {
  const fields = timelineTargetSourceFields({ src: '/a.mp4', fileId: 'file-a' });

  it('matches the clip the transform started from', () => {
    expect(
      timelineTargetSourceMatches(fields, { src: '/a.mp4', fileId: 'file-a' })
    ).toBe(true);
  });

  it('rejects replaced media, including same-src file changes', () => {
    expect(
      timelineTargetSourceMatches(fields, { src: '/b.mp4', fileId: 'file-b' })
    ).toBe(false);
    expect(
      timelineTargetSourceMatches(fields, { src: '/a.mp4', fileId: 'file-b' })
    ).toBe(false);
    expect(timelineTargetSourceMatches(fields, undefined)).toBe(false);
  });

  it('rejects targets that recorded no source identity', () => {
    expect(timelineTargetSourceMatches({}, { src: '/a.mp4' })).toBe(false);
  });

  it('fails closed when a fingerprint or readable source disagrees', () => {
    expect(
      timelineTargetSourceMatches(
        { ...fields, sourceSrc: '/other.mp4' },
        { src: '/a.mp4', fileId: 'file-a' }
      )
    ).toBe(false);
    expect(
      timelineTargetSourceMatches(
        { sourceFingerprint: 'not-the-right-hash' },
        { src: '/a.mp4', fileId: 'file-a' }
      )
    ).toBe(false);
  });
});
