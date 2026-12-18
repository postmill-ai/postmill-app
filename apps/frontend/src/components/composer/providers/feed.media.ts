import {
  hasValidMediaDimensions,
  MediaDimensions,
} from '@postmill-ai/frontend/components/composer/media';

export const MIN_FEED_MEDIA_RATIO = 4 / 5;
export const MAX_FEED_MEDIA_RATIO = 1.91;

export const getFeedMediaRatio = (dimensions: MediaDimensions) => {
  if (!hasValidMediaDimensions(dimensions)) {
    return MAX_FEED_MEDIA_RATIO;
  }

  return Math.min(
    MAX_FEED_MEDIA_RATIO,
    Math.max(MIN_FEED_MEDIA_RATIO, dimensions.width / dimensions.height)
  );
};

export const isFeedMediaCroppedToPortrait = (
  dimensions: MediaDimensions
) =>
  hasValidMediaDimensions(dimensions) &&
  dimensions.width / dimensions.height < MIN_FEED_MEDIA_RATIO;
