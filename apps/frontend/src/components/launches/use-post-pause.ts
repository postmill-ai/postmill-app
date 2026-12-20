import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';

export interface MissedPausedPost {
  id: string;
  content: string;
  publishDate: string;
  pausedAt: string;
  intervalInDays: number | null;
  kind: 'post' | 'repeat';
  integration: {
    name: string;
    picture: string | null;
    providerIdentifier: string;
    providerVersion: string | null;
  };
}

export interface PostPauseStatus {
  organizationName: string;
  paused: boolean;
  resumeDispatchPending: boolean;
  pausedAt: string | null;
  pausedById: string | null;
  pausedByName: string | null;
  scheduledCount: number;
  channelCount: number;
  missedPosts: MissedPausedPost[];
}

export const usePostPause = () => {
  const fetch = useFetch();
  return useSWR<PostPauseStatus>('/posts/pause', async (url: string) => {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error('could_not_load_pause_status');
    }
    return response.json();
  });
};
