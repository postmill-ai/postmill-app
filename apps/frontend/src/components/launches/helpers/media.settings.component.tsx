'use client';

import { EventEmitter } from 'events';
import React, { FC, useCallback, useEffect, useRef, useState } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { hasExtension } from '@postmill-ai/helpers/utils/has.extension';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { aiErrorMessage } from '@postmill-ai/frontend/components/ai/ai-error-message';
import { readApiError } from '@postmill-ai/frontend/components/ai/provider-error';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
const postUrlEmitter = new EventEmitter();

export const MediaSettingsLayout = () => {
  const [showPostSelector, setShowPostSelector] = useState(false);
  const [media, setMedia] = useState(undefined);
  const [callback, setCallback] = useState<{
    callback: (tag: {
      id: string;
      name: string;
      path: string;
      thumbnail: string;
      alt: string;
    }) => void;
     
  } | null>({
    callback: (params: {
      id: string;
      name: string;
      path: string;
      thumbnail: string;
      alt: string;
    }) => {},
  } as any);
  const handleShow = useCallback(
    (params: {
      media: any;
      callback: (url: {
        id: string;
        name: string;
        path: string;
        thumbnail: string;
        alt: string;
      }) => void;
    }) => {
      setCallback(params);
      setMedia(params.media);
      setShowPostSelector(true);
    },
    []
  );

  useEffect(() => {
    postUrlEmitter.on('show', handleShow);
    return () => {
      setShowPostSelector(false);
      setCallback(null);
      setMedia(undefined);
      postUrlEmitter.off('show', handleShow);
    };
  }, [handleShow]);
  const close = useCallback(() => {
    setShowPostSelector(false);
    setCallback(null);
    setMedia(undefined);
  }, []);
  if (!showPostSelector) {
    return <></>;
  }
  return (
    <MediaComponentInner
      media={media}
      onClose={close}
      onSelect={callback?.callback!}
    />
  );
};

export const useMediaSettings = () => {
  return useCallback((media: any) => {
    return new Promise((resolve) => {
      postUrlEmitter.emit('show', {
        media,
        callback: (value: any) => {
          resolve(value);
        },
      });
    });
  }, []);
};

export const CreateThumbnail: FC<{
  onSelect: (blob: Blob, timestampMs: number) => void;
  media:
    | {
        id: string;
        name: string;
        path: string;
        thumbnail?: string;
        alt?: string;
      }
    | undefined;
  altText?: string;
  onAltTextChange?: (altText: string) => void;
}> = (props) => {
  const { onSelect, media } = props;
  const { backendUrl } = useVariables();
  const t = useT();
  const toaster = useToaster();
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isLoaded, setIsLoaded] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);

  const handleLoadedMetadata = useCallback(() => {
    setDuration(videoRef?.current?.duration);
    setIsLoaded(true);
  }, []);

  const handleTimeUpdate = useCallback(() => {
    setCurrentTime(videoRef?.current?.currentTime);
  }, []);

  const handleSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
      setCurrentTime(time);
    }
  }, []);

  const captureFrame = useCallback(async () => {
    setIsCapturing(true);

    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');

      if (!ctx) {
        setIsCapturing(false);
        return;
      }

      // Set canvas dimensions to match video
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      // Draw current frame to canvas
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      // Get timestamp in milliseconds
      const timestampMs = Math.round(currentTime * 1000);

      // Convert canvas to blob
      canvas.toBlob(
        (blob: Blob | null) => {
          if (blob) {
            onSelect(blob, timestampMs);
          }
          setIsCapturing(false);
        },
        'image/jpeg',
        0.8
      );
    } catch (error) {
      console.error('Error capturing frame:', error);
      setIsCapturing(false);

      // Fallback: try to capture using a different approach
      try {
        const video = videoRef.current;
        if (video) {
          // Create a temporary canvas element
          const tempCanvas = document.createElement('canvas');
          const tempCtx = tempCanvas.getContext('2d');

          if (tempCtx) {
            tempCanvas.width = video.videoWidth;
            tempCanvas.height = video.videoHeight;
            tempCtx.drawImage(video, 0, 0);

            // Get timestamp in milliseconds
            const timestampMs = Math.round(currentTime * 1000);

            tempCanvas.toBlob(
              (blob: Blob | null) => {
                if (blob) {
                  onSelect(blob, timestampMs);
                }
                setIsCapturing(false);
              },
              'image/jpeg',
              0.8
            );
          }
        }
      } catch (fallbackError) {
        console.error('Fallback capture also failed:', fallbackError);
        toaster.show(
          t(
            'unable_to_capture_frame',
            'Unable to capture frame. This might be due to CORS restrictions on the video source.'
          ),
          'warning'
        );
        setIsCapturing(false);
      }
    }
  }, [onSelect, currentTime, t, toaster]);

  const formatTime = useCallback((seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }, []);

  if (!media) return null;

  return (
    <div className="flex flex-col space-y-4">
      <div className="relative bg-black rounded-lg overflow-hidden">
        <video
          ref={videoRef}
          src={
            backendUrl + '/public/stream?url=' + encodeURIComponent(media.path)
          }
          className="w-full h-[200px] object-contain"
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          muted
          preload="metadata"
          crossOrigin="anonymous"
        />
        <canvas ref={canvasRef} className="hidden" />
      </div>

      {isLoaded && (
        <>
          <div className="flex flex-col space-y-2">
            <input
              type="range"
              min="0"
              max={duration}
              step="0.1"
              value={currentTime}
              onChange={handleSeek}
              className="w-full h-2 bg-newTableHeader rounded-lg appearance-none cursor-pointer slider"
              style={{
                background: `linear-gradient(to right, #2b5cd3 0%, #2b5cd3 ${
                  (currentTime / duration) * 100
                }%, #374151 ${(currentTime / duration) * 100}%, #374151 100%)`,
              }}
            />
            <div className="flex justify-between text-sm text-textColor">
              <span>{formatTime(currentTime)}</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>

          <div className="flex justify-center">
            <button
              onClick={captureFrame}
              disabled={isCapturing}
              className="bg-btnPrimary text-white px-6 py-2 rounded-lg hover:bg-btnPrimary/80 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isCapturing
                ? t('capturing', 'Capturing...')
                : t('select_this_frame', 'Select This Frame')}
            </button>
          </div>
        </>
      )}

      <style jsx>{`
        .slider::-webkit-slider-thumb {
          appearance: none;
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background: #2b5cd3;
          cursor: pointer;
          border: 2px solid #ffffff;
          box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
        }

        .slider::-moz-range-thumb {
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background: #2b5cd3;
          cursor: pointer;
          border: 2px solid #ffffff;
          box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
        }
      `}</style>
    </div>
  );
};

class MediaSaveError extends Error {}

export const MediaComponentInner: FC<{
  onClose: () => void;
  onSelect: (media: {
    id: string;
    name: string;
    path: string;
    thumbnail: string;
    alt: string;
  }) => void;
  media:
    | {
        id: string;
        name: string;
        path: string;
        thumbnail: string;
        alt: string;
        thumbnailTimestamp?: number;
      }
    | undefined;
  focusAltText?: boolean;
}> = (props) => {
  const { onClose, onSelect, media, focusAltText = false } = props;
  const setActivateExitButton = useLaunchStore((e) => e.setActivateExitButton);
  const newFetch = useFetch();
  const t = useT();
  const [newThumbnail, setNewThumbnail] = useState<string | null>(null);
  const [isEditingThumbnail, setIsEditingThumbnail] = useState(false);
  const [altText, setAltText] = useState<string>(media?.alt || '');
  const [loading, setLoading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [altTextLoading, setAltTextLoading] = useState(false);
  const [altTextError, setAltTextError] = useState<string | null>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(
    props.media?.thumbnail || null
  );
  const [thumbnailTimestamp, setThumbnailTimestamp] = useState<number | null>(
    props.media?.thumbnailTimestamp || null
  );
  const altTextInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focusAltText) return;
    const frame = requestAnimationFrame(() => altTextInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focusAltText]);

  useEffect(() => {
    setActivateExitButton(false);
    return () => {
      setActivateExitButton(true);
    };
  }, []);

  const save = useCallback(async () => {
    setLoading(true);
    setSaveError(null);
    const fallbackError = t('save_failed', 'Failed to save');

    try {
      let path = thumbnail || '';
      if (newThumbnail) {
        const thumbnailResponse = await fetch(newThumbnail);
        if (!thumbnailResponse.ok) {
          throw new MediaSaveError(fallbackError);
        }
        const blob = await thumbnailResponse.blob();
        const formData = new FormData();
        formData.append('file', blob, 'media.jpg');
        formData.append('preventSave', 'true');
        const uploadResponse = await newFetch('/files/upload-simple', {
          method: 'POST',
          body: formData,
        });
        const data = await uploadResponse.json().catch(() => null);
        if (!uploadResponse.ok || !data?.path) {
          throw new MediaSaveError(
            typeof data?.message === 'string' ? data.message : fallbackError
          );
        }
        path = data.path;
      }

      const informationResponse = await newFetch('/files/information', {
        method: 'POST',
        body: JSON.stringify({
          id: props.media.id,
          alt: altText,
          thumbnail: path,
          thumbnailTimestamp: thumbnailTimestamp,
        }),
      });
      const savedMedia = await informationResponse.json().catch(() => null);
      if (!informationResponse.ok || !savedMedia) {
        throw new MediaSaveError(
          typeof savedMedia?.message === 'string'
            ? savedMedia.message
            : fallbackError
        );
      }

      onSelect(savedMedia);
      onClose();
    } catch (error) {
      setSaveError(
        error instanceof MediaSaveError && error.message
          ? error.message
          : fallbackError
      );
    } finally {
      setLoading(false);
    }
  }, [
    altText,
    newFetch,
    newThumbnail,
    onClose,
    onSelect,
    props.media.id,
    t,
    thumbnail,
    thumbnailTimestamp,
  ]);

  const generateAltText = useCallback(async () => {
    if (!media?.path) {
      setAltTextError(t('no_media_selected', 'No media selected'));
      return;
    }

    setAltTextLoading(true);
    setAltTextError(null);

    try {
      const response = await newFetch('/ai/media', {
        method: 'POST',
        body: JSON.stringify({
          operation: 'alt-text',
          imageUrl: media.path,
        }),
      });

      if (!response.ok) {
        // Budget refusals arrive as `{ error: 'BudgetExceeded', message:
        // 'org_budget_exceeded' }` (429 after KAN-1660, 500 before it). Map
        // them to copy — never print the raw reason code in the panel.
        const apiError = await readApiError(response);
        setAltTextError(
          aiErrorMessage(
            t,
            apiError.body,
            'failed_to_generate_alt_text',
            'Failed to generate alt text'
          )
        );
        return;
      }

      const data = await response.json();
      setAltText(data.altText || data.text || data.url || '');
    } catch (err: any) {
      setAltTextError(
        err?.message ||
          t('failed_to_generate_alt_text', 'Failed to generate alt text')
      );
    } finally {
      setAltTextLoading(false);
    }
  }, [media?.path, newFetch, t]);

  return (
    <div className="mt-[10px] flex flex-col gap-[20px]">
      <div className="flex flex-col space-y-2">
        <label htmlFor="media-alt-text" className="text-sm text-textColor font-medium">
          {t('alt_text_for_accessibility', 'Alt Text (for accessibility)')}
        </label>
        <input
          ref={altTextInputRef}
          id="media-alt-text"
          type="text"
          value={altText}
          onChange={(e) => setAltText(e.target.value)}
          placeholder={t(
            'describe_the_image_video_content',
            'Describe the image/video content...'
          )}
          className="w-full px-3 py-2 bg-newBgColorInner border border-newTableBorder rounded-lg text-textColor placeholder-gray-400 focus:outline-hidden focus:ring-2 focus:ring-btnPrimary focus:border-transparent"
        />
        <div className="flex items-center gap-[8px]">
          <button
            type="button"
            disabled={altTextLoading}
            onClick={generateAltText}
            className="text-[12px] font-medium px-[12px] py-[6px] rounded-[6px] bg-btnPrimary text-white hover:bg-btnPrimary/80 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-[6px]"
          >
            {altTextLoading ? (
              <svg
                className="animate-spin h-[14px] w-[14px]"
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
              >
                <circle
                  className="opacity-25"
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="currentColor"
                  strokeWidth="4"
                />
                <path
                  className="opacity-75"
                  fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                />
              </svg>
            ) : null}
            {altTextLoading
              ? t('generating', 'Generating...')
              : t('generate_alt_text', 'Generate Alt Text')}
          </button>
        </div>
        {altTextError && (
          // Its own line: a budget/provider explanation is longer than a
          // status chip and must not squeeze the button label. role="alert"
          // so assistive tech announces the failure.
          <p role="alert" className="text-[12px] text-dangerText">
            {altTextError}
          </p>
        )}
      </div>
      {hasExtension(media?.path, 'mp4') && (
        <>
          {/* Alt Text Input */}
          <div>
            {!isEditingThumbnail ? (
              <div className="flex flex-col">
                {/* Show existing thumbnail if it exists */}
                {(newThumbnail || thumbnail) && (
                  <div className="flex flex-col space-y-2">
                    <span className="text-sm text-textColor">
                      {t('current_thumbnail_colon', 'Current Thumbnail:')}
                    </span>
                    {/* eslint-disable-next-line @next/next/no-img-element -- external media thumbnail */}
                    <img
                      src={newThumbnail || thumbnail}
                      alt={t('current_thumbnail', 'Current thumbnail')}
                      className="max-w-full max-h-[500px] object-contain rounded-lg border border-newTableBorder"
                    />
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex space-x-2">
                  <button
                    disabled={loading}
                    onClick={() => setIsEditingThumbnail(true)}
                    className="bg-third text-textColor px-6 py-2 rounded-lg hover:bg-third/80 transition-all flex-1 border border-newTableBorder"
                  >
                    {media.thumbnail || newThumbnail
                      ? t('edit_thumbnail', 'Edit Thumbnail')
                      : t('create_thumbnail', 'Create Thumbnail')}
                  </button>
                  {(thumbnail || newThumbnail) && (
                    <button
                      disabled={loading}
                      onClick={() => {
                        setNewThumbnail(null);
                        setThumbnail(null);
                      }}
                      className="bg-red-600 text-white px-6 py-2 rounded-lg hover:bg-red-600/80 transition-all flex-1 border border-red-700"
                    >
                      {t('clear_thumbnail', 'Clear Thumbnail')}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div>
                {/* Back button */}
                <div className="flex justify-start">
                  <button
                    onClick={() => setIsEditingThumbnail(false)}
                    className="text-textColor hover:text-white transition-colors flex items-center space-x-2"
                  >
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      xmlns="http://www.w3.org/2000/svg"
                    >
                      <path
                        d="M19 12H5M12 19L5 12L12 5"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>{t('back', 'Back')}</span>
                  </button>
                </div>

                {/* Thumbnail Editor */}
                <CreateThumbnail
                  onSelect={(blob: Blob, timestampMs: number) => {
                    // Convert blob to base64 or handle as needed
                    const reader = new FileReader();
                    reader.onload = () => {
                      // You can handle the result here - for now just call onSelect with the blob URL
                      const url = URL.createObjectURL(blob);
                      setNewThumbnail(url);
                      setThumbnailTimestamp(timestampMs);
                      setIsEditingThumbnail(false);
                    };
                    reader.readAsDataURL(blob);
                  }}
                  media={media}
                  altText={altText}
                  onAltTextChange={setAltText}
                />
              </div>
            )}
          </div>
        </>
      )}

      {!isEditingThumbnail && (
        <>
          {saveError && (
            <div role="alert" className="text-[13px] text-dangerText">
              {saveError}
            </div>
          )}
          <div className="flex space-x-2 mt-[20px]!">
            <button
              disabled={loading}
              onClick={onClose}
              className="flex-1 bg-gray-600 text-white px-6 py-2 rounded-lg hover:bg-gray-600/80 transition-all"
            >
              {t('cancel', 'Cancel')}
            </button>
            <button
              disabled={loading}
              onClick={save}
              className="flex-1 bg-btnPrimary text-white px-6 py-2 rounded-lg hover:bg-btnPrimary/80 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('save_changes', 'Save Changes')}
            </button>
          </div>
        </>
      )}
    </div>
  );
};
