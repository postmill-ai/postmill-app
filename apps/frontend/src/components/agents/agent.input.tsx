'use client';

import React, { useMemo, useRef, useState } from 'react';
import { useCopilotContext } from '@copilotkit/react-core';
import AutoResizingTextarea from '@postmill-ai/frontend/components/agents/agent.textarea';
import { InputProps, useChatContext } from '@copilotkit/react-ui';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
const MAX_NEWLINES = 6;

export const Input = ({
  inProgress,
  onSend,
  isVisible = false,
  onStop,
  onUpload,
  hideStopButton = false,
  onChange,
}: InputProps & { onChange?: (value: string) => void }) => {
  const context = useChatContext();
  const copilotContext = useCopilotContext();
  const t = useT();
  const showPoweredBy = !copilotContext.copilotApiConfig?.publicApiKey;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [isComposing, setIsComposing] = useState(false);

  const handleDivClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;

    // If the user clicked a button or inside a button, don't focus the textarea
    if (target.closest('button')) return;

    // If the user clicked the textarea, do nothing (it's already focused)
    if (target.tagName === 'TEXTAREA') return;

    // Otherwise, focus the textarea
    textareaRef.current?.focus();
  };

  const [text, setText] = useState('');
  const send = () => {
    if (inProgress) return;
    onSend(text);
    setText('');

    textareaRef.current?.focus();
  };

  const isInProgress = inProgress;
  const buttonIcon =
    isInProgress && !hideStopButton
      ? context.icons.stopIcon
      : context.icons.sendIcon;

  const canSend = useMemo(() => {
    const interruptActions = Object.values(
      copilotContext.interruptActions || {}
    ) as Array<{ event?: { name?: string; response?: unknown } }>;
    const interruptInProgress = interruptActions.some((action) => {
      const event = action?.event;
      return event?.name === 'LangGraphInterruptEvent' && !event?.response;
    });
    return !isInProgress && text.trim().length > 0 && !interruptInProgress;
  }, [copilotContext.interruptActions, isInProgress, text]);

  const canStop = useMemo(() => {
    return isInProgress && !hideStopButton;
  }, [isInProgress, hideStopButton]);

  const sendDisabled = !canSend && !canStop;

  return (
    <div
      className={`copilotKitInputContainer ${
        showPoweredBy ? 'poweredByContainer' : ''
      }`}
    >
      <div className="copilotKitInput" onClick={handleDivClick}>
        <AutoResizingTextarea
          ref={textareaRef}
          placeholder={context.labels.placeholder}
          maxRows={MAX_NEWLINES}
          value={text}
          onChange={(event) => {
            onChange?.(event.target.value);
            setText(event.target.value);
          }}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !isComposing) {
              event.preventDefault();
              if (canSend) {
                send();
              }
            }
          }}
        />
        <div className="copilotKitInputControls">
          {onUpload && (
            <button
              onClick={onUpload}
              className="copilotKitInputControlButton"
              aria-label={t('upload_attachment', 'Upload attachment')}
            >
              {context.icons.uploadIcon}
            </button>
          )}

          <div style={{ flexGrow: 1 }} />
          <button
            disabled={sendDisabled}
            onClick={isInProgress && !hideStopButton ? onStop : send}
            aria-label={
              isInProgress && !hideStopButton
                ? t('stop_generating', 'Stop generating')
                : t('send_message', 'Send message')
            }
            data-copilotkit-in-progress={inProgress}
            data-test-id={
              inProgress
                ? 'copilot-chat-request-in-progress'
                : 'copilot-chat-ready'
            }
            className="copilotKitInputControlButton"
          >
            {buttonIcon}
          </button>
        </div>
      </div>
    </div>
  );
};
