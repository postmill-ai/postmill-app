import { DeletePostResult } from './social-provider';

export function splitReleaseIds(releaseId: string): string[] {
  return releaseId.split(',').map((id) => id.trim()).filter(Boolean);
}

export class SocialNotFoundError extends Error {
  constructor(message = 'Platform resource not found') {
    super(message);
    this.name = 'SocialNotFoundError';
  }
}

export async function runSocialDelete(
  request: () => Promise<unknown>
): Promise<DeletePostResult> {
  try {
    await request();
    return { status: 'deleted' };
  } catch (error: any) {
    if (error instanceof SocialNotFoundError) {
      return { status: 'already_deleted' };
    }
    const status = error?.status ?? error?.statusCode ?? error?.code ?? error?.response?.status;
    if (status === 404) {
      return { status: 'already_deleted' };
    }
    throw error;
  }
}
