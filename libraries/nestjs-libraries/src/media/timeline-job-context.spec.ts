import { describe, expect, it } from 'vitest';
import {
  parseTimelineDesignTarget,
  serializeTimelineDesignTarget,
} from './timeline-job-context';

describe('timeline job context', () => {
  const target = {
    kind: 'segment' as const,
    outputIndex: 1,
    trackId: 'track-1',
    clipId: 'clip-1',
  };

  it('round-trips a target through the persisted JSON', () => {
    expect(parseTimelineDesignTarget(serializeTimelineDesignTarget(target))).toEqual(target);
  });

  it('round-trips the originating source identity', () => {
    const withSource = {
      ...target,
      sourceFingerprint: '0123456789abcdef',
      sourceSrc: '/uploads/clip.mp4',
      sourceFileId: 'file-1',
    };
    expect(parseTimelineDesignTarget(serializeTimelineDesignTarget(withSource))).toEqual(
      withSource
    );
  });

  it('serializes only the recognised fields', () => {
    expect(
      JSON.parse(
        serializeTimelineDesignTarget({ ...target, extra: 'ignored' } as typeof target)!
      )
    ).toEqual(target);
  });

  it('returns null for absent or invalid persisted values', () => {
    expect(serializeTimelineDesignTarget(null)).toBeNull();
    expect(parseTimelineDesignTarget(null)).toBeNull();
    expect(parseTimelineDesignTarget('')).toBeNull();
    expect(parseTimelineDesignTarget('not-json')).toBeNull();
    expect(parseTimelineDesignTarget(JSON.stringify({ ...target, kind: 'insert' }))).toBeNull();
    expect(parseTimelineDesignTarget(JSON.stringify({ ...target, outputIndex: -1 }))).toBeNull();
    expect(parseTimelineDesignTarget(JSON.stringify({ ...target, trackId: '' }))).toBeNull();
    expect(parseTimelineDesignTarget(JSON.stringify({ ...target, clipId: '' }))).toBeNull();
    expect(
      parseTimelineDesignTarget(JSON.stringify({ ...target, sourceFingerprint: '' }))
    ).toBeNull();
    expect(
      parseTimelineDesignTarget(JSON.stringify({ ...target, sourceFingerprint: 7 }))
    ).toBeNull();
    expect(parseTimelineDesignTarget(JSON.stringify({ ...target, sourceSrc: '' }))).toBeNull();
    expect(
      parseTimelineDesignTarget(JSON.stringify({ ...target, sourceFileId: 'x'.repeat(201) }))
    ).toBeNull();
  });
});
