/**
 * Timing rules for dividing a clip's timed text at a cut — shared by the
 * timeline's Split action and Freeze Frame so a continuation resumes the
 * reveal/captions instead of replaying them from the start.
 *
 * A split continuation keeps the SAME clip-local data (`words`, reveal window)
 * and carries the elapsed time before its new start in a clip-local offset.
 * Both video renderers add that offset when they sample the clip, so every
 * playhead lands on the value the unsplit clip showed.
 */

import type { CaptionWord } from './designer-doc.schema';
import { MAX_VIDEO_DURATION_MS } from './designer-doc.limits';
import type { TextReveal } from './text-reveal';

export interface SplitTimedTextInput {
  startMs: number;
  endMs: number;
  textReveal?: TextReveal;
  words?: CaptionWord[];
  /** Elapsed timed-text time before this clip starts (a previous split). */
  wordsOffsetMs?: number;
}

export interface SplitTimedTextPart {
  textReveal?: TextReveal;
  words?: CaptionWord[];
  wordsOffsetMs?: number;
}

const cloneWords = (words: CaptionWord[]): CaptionWord[] =>
  words.map((word) => ({ ...word }));

/**
 * Divide timed text at `cutOffsetMs` into the first half and the second half.
 *
 * Text reveals accumulate their elapsed time on the second half (clamped to
 * the reveal window, so a re-split of a stretched continuation stays inside
 * the schema limit). An implicit whole-clip window is pinned to the ORIGINAL
 * duration on both halves — otherwise the second half would squeeze the same
 * reveal into a shorter clip.
 *
 * Caption words stay identical on both halves: a caption clip draws every word
 * and only restyles the active one, so windowing/re-timing them would reflow
 * the line at the cut and put `text` out of step with `words` (an inline edit
 * then re-derives wrong timings). The elapsed time rides `wordsOffsetMs`
 * instead, which is clip-local and never propagates to a linked variant.
 */
export const splitTimedText = (
  clip: SplitTimedTextInput,
  cutOffsetMs: number
): { first: SplitTimedTextPart; second: SplitTimedTextPart } => {
  const first: SplitTimedTextPart = {};
  const second: SplitTimedTextPart = {};

  if (clip.textReveal) {
    const durationMs = clip.textReveal.durationMs && clip.textReveal.durationMs > 0
      ? clip.textReveal.durationMs
      : Math.max(0, clip.endMs - clip.startMs);
    const reveal: TextReveal = { ...clip.textReveal, durationMs };
    first.textReveal = { ...reveal };
    second.textReveal = {
      ...reveal,
      // Progress is already 1 past the window, so clamping changes nothing
      // visible while keeping the strict schema happy.
      offsetMs: Math.min(durationMs, (reveal.offsetMs ?? 0) + cutOffsetMs),
    };
  }

  if (clip.words?.length) {
    first.words = cloneWords(clip.words);
    second.words = cloneWords(clip.words);
    if (clip.wordsOffsetMs) first.wordsOffsetMs = clip.wordsOffsetMs;
    second.wordsOffsetMs = Math.min(
      MAX_VIDEO_DURATION_MS,
      (clip.wordsOffsetMs ?? 0) + cutOffsetMs
    );
  }

  return { first, second };
};
