import * as os from 'os';

/**
 * User-facing message stored on a media job when the server cannot render
 * video because its Podman worker image is missing. The detailed cause belongs
 * in the operator log/Sentry, never in the per-job error shown in the UI.
 */
export const RENDER_UNAVAILABLE_MESSAGE =
  'Video rendering is not available on this server. Ask your administrator.';

/** Fixed Sentry fingerprint: one misconfiguration is one operator issue, not one per job. */
export const RENDER_MISCONFIGURED_FINGERPRINT = 'video-render-misconfigured';

/**
 * The name of the user that runs the backend/Podman CLI. Podman stores images
 * per user, so the operator must build the render image as this user.
 */
export function podmanUserLabel(): string {
  try {
    const info = os.userInfo();
    return info.uid >= 0 ? `${info.username} (uid ${info.uid})` : info.username;
  } catch {
    const name = process.env.USER || process.env.LOGNAME || 'unknown';
    return name;
  }
}

/** The build command documented in `docs/operations-guide/video-rendering.md`. */
export function renderBuildCommand(image: string): string {
  return `podman build -f docker/Containerfile.render -t ${image} .`;
}

/**
 * Thrown when the Podman render worker image is absent (or Podman cannot see
 * it). This is an operator misconfiguration, not a render failure: the caller
 * must not report it to Sentry per job or surface the raw Podman stderr to the
 * user. It names the image, the backend user, and the documented build command
 * so the fix is obvious from one log line.
 */
export class RenderMisconfiguredError extends Error {
  override readonly name = 'RenderMisconfiguredError';
  readonly buildCommand: string;

  constructor(
    readonly image: string,
    readonly user: string,
  ) {
    const buildCommand = renderBuildCommand(image);
    super(
      `Render image '${image}' is not available to backend user '${user}'. ` +
        `Build it as that user: ${buildCommand}`,
    );
    this.buildCommand = buildCommand;
  }
}
