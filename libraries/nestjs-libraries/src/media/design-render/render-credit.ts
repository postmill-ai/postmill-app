/**
 * Credit sentinel for renders that must never consume a `video_export`
 * credit (template previews). Distinct from NULL on purpose: merge jobs run
 * with a NULL creditType and ARE charged — a null-means-free rule would
 * silently unmeter them. The VIDEO_EXPORTS in-flight gate counts only
 * `creditType: 'video_export'` rows, so 'none' jobs never hold a slot either.
 *
 * Kept in its own module so crash-recovery code can import the sentinel
 * without pulling in `VideoRenderService` (which imports the lifecycle service).
 */
export const NO_CREDIT = 'none';
