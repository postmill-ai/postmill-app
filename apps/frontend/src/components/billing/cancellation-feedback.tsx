'use client';

import React, { useCallback, useState } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { Textarea } from '@postmill-ai/react/form/textarea';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';

export interface CancellationFeedbackValue {
  reason?: string;
  feedback?: string;
}

type FeedbackMode = 'cancel' | 'feedback';

const REASONS = [
  ['too_expensive', 'cancellation_reason_too_expensive', 'Too expensive'],
  ['not_using', 'cancellation_reason_not_using', 'Not using it'],
  ['missing_features', 'cancellation_reason_missing_features', 'Missing features'],
  ['technical_issues', 'cancellation_reason_technical_issues', 'Technical issues'],
  ['switching_service', 'cancellation_reason_switching_service', 'Switching service'],
  ['other', 'cancellation_reason_other', 'Other'],
] as const;

export const CancellationFeedback: React.FC<{
  mode: FeedbackMode;
  onSubmit: (value: CancellationFeedbackValue) => void;
  onSkip: () => void;
}> = ({ mode, onSubmit, onSkip }) => {
  const t = useT();
  const [reason, setReason] = useState<string>();
  const [feedback, setFeedback] = useState('');

  return (
    <div className="flex flex-col gap-[20px] text-start">
      <div className="text-[14px] text-newTableText">
        {t(
          'cancellation_feedback_optional',
          'Share a reason if you would like to help us improve. This is optional.'
        )}
      </div>
      <div className="flex flex-wrap gap-[8px]" aria-label={t('cancellation_reasons', 'Cancellation reasons')}>
        {REASONS.map(([value, key, fallback]) => (
          <Button
            key={value}
            secondary={reason !== value}
            aria-pressed={reason === value}
            onClick={() => setReason((current) => current === value ? undefined : value)}
          >
            {t(key, fallback)}
          </Button>
        ))}
      </div>
      <Textarea
        className="bg-newBgColorInner min-h-[110px]"
        label={t('cancellation_feedback_details', 'Tell us more (optional)')}
        name="cancellationFeedback"
        disableForm
        maxLength={2000}
        aria-label={t('cancellation_feedback_details', 'Tell us more (optional)')}
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
      />
      <div className="flex flex-wrap justify-between gap-[12px]">
        <Button secondary onClick={onSkip}>
          {mode === 'cancel'
            ? t('cancellation_skip_and_cancel', 'Skip and cancel')
            : t('cancellation_skip_feedback', 'Skip feedback')}
        </Button>
        <Button
          danger={mode === 'cancel'}
          disabled={mode === 'feedback' && !reason && !feedback.trim()}
          onClick={() => onSubmit({ reason, feedback: feedback.trim() || undefined })}
        >
          {mode === 'cancel'
            ? t('cancel_subscription_1', 'Cancel subscription')
            : t('cancellation_send_feedback', 'Send feedback')}
        </Button>
      </div>
    </div>
  );
};

export const useCancellationFeedbackModal = () => {
  const modal = useModals();
  const t = useT();

  return useCallback(
    (mode: FeedbackMode) =>
      new Promise<CancellationFeedbackValue | null>((resolve) => {
        modal.openModal({
          title: t('cancellation_feedback_title', 'Why did you cancel?'),
          size: 560,
          onClose: () => resolve(null),
          children: (close) => (
            <CancellationFeedback
              mode={mode}
              onSkip={() => {
                resolve({});
                close();
              }}
              onSubmit={(value) => {
                resolve(value);
                close();
              }}
            />
          ),
        });
      }),
    [modal, t]
  );
};
