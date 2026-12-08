'use client';

import { FC, useCallback, useEffect, useMemo, useRef } from 'react';
import * as Sentry from '@sentry/nextjs';
import useCookie from 'react-use-cookie';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { modeEmitter } from '@postmill-ai/frontend/components/layout/mode.component';
import { HelpIcon } from '@postmill-ai/frontend/components/ui/icons';
import { POSTMILL_FEEDBACK_THEME } from '@postmill-ai/react/sentry/initialize.sentry.client';

export const AttachToFeedbackIcon: FC = () => {
  const { sentryDsn } = useVariables();
  const user = useUser();
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const removeIdentityListener = useRef<(() => void) | undefined>(undefined);
  const [mode, setMode] = useCookie('mode', 'dark');
  const name =
    [user?.profile?.name, user?.profile?.lastName]
      .filter((part) => part?.trim())
      .join(' ')
      .trim() || undefined;
  const email = user?.email || undefined;

  const clearIdentityListener = useCallback(() => {
    removeIdentityListener.current?.();
    removeIdentityListener.current = undefined;
  }, []);

  const attachIdentity = useCallback(() => {
    clearIdentityListener();
    const client = Sentry.getClient();
    if (!client || (!name && !email)) return;

    removeIdentityListener.current = client.on('beforeSendFeedback', (event) => {
      event.contexts.feedback = {
        ...event.contexts.feedback,
        ...(name ? { name } : {}),
        ...(email ? { contact_email: email } : {}),
      };
    });
  }, [clearIdentityListener, email, name]);

  const handleMode = useCallback(
    (value: string) => {
      setMode(value);
    },
    [setMode]
  );

  useEffect(() => {
    modeEmitter.on('mode', handleMode);
    return () => {
      modeEmitter.off('mode', handleMode);
    };
  }, [handleMode]);

  const feedback = useMemo(() => {
    if (!sentryDsn) return undefined;
    try {
      return Sentry.getFeedback?.();
    } catch {
      return undefined;
    }
  }, [sentryDsn]);

  const options = useMemo(
    () => ({
      showBranding: false,
      showName: false,
      showEmail: false,
      colorScheme: mode === 'light' ? ('light' as const) : ('dark' as const),
      themeLight: POSTMILL_FEEDBACK_THEME.themeLight,
      themeDark: POSTMILL_FEEDBACK_THEME.themeDark,
      onFormOpen: attachIdentity,
      onFormClose: clearIdentityListener,
      onFormSubmitted: clearIdentityListener,
      formTitle: t('report_a_problem', 'Report a problem'),
      triggerLabel: t('help_and_report_a_problem', 'Help & report a problem'),
      triggerAriaLabel: t('help_and_report_a_problem', 'Help & report a problem'),
      messageLabel: t('what_happened', 'What happened?'),
      messagePlaceholder: t(
        'what_happened_and_what_did_you_expect',
        'What happened? What did you expect?'
      ),
      isRequiredLabel: t('feedback_required', '(required)'),
      cancelButtonLabel: t('cancel', 'Cancel'),
      submitButtonLabel: t('send_report', 'Send report'),
      confirmButtonLabel: t('feedback_confirm', 'Confirm'),
      successMessageText: t('thank_you_for_your_report', 'Thank you for your report!'),
      addScreenshotButtonLabel: t('add_a_screenshot', 'Add a screenshot'),
      removeScreenshotButtonLabel: t('remove_screenshot', 'Remove screenshot'),
      highlightToolText: t('feedback_highlight', 'Highlight'),
      hideToolText: t('feedback_hide', 'Hide'),
      removeHighlightText: t('remove', 'Remove'),
      errorEmptyMessageText: t(
        'feedback_empty_message',
        'Describe what happened before sending your report.'
      ),
      errorNoClientText: t(
        'feedback_no_client',
        'Reports are not configured on this deployment.'
      ),
      errorTimeoutText: t(
        'feedback_timeout',
        'We could not confirm that your report was sent. Please try again.'
      ),
      errorForbiddenText: t(
        'feedback_forbidden',
        'This deployment is not allowed to send reports.'
      ),
      errorGenericText: t(
        'feedback_generic_error',
        'Your report could not be sent. Check your connection or ad-blocker and try again.'
      ),
    }),
    [attachIdentity, clearIdentityListener, mode, t]
  );

  useEffect(() => {
    if (feedback && buttonRef.current) {
      feedback.setTheme(options.colorScheme);
      return feedback.attachTo(buttonRef.current, options);
    }
  }, [feedback, options]);

  useEffect(() => clearIdentityListener, [clearIdentityListener]);

  if (!sentryDsn) return null;

  const label = t('help_and_report_a_problem', 'Help & report a problem');

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      data-tooltip-id="tooltip"
      data-tooltip-content={label}
      className="flex h-[36px] w-[36px] items-center justify-center rounded-[8px] hover:bg-boxHover hover:text-newTextColor"
    >
      <HelpIcon size={24} aria-hidden="true" />
    </button>
  );
};
