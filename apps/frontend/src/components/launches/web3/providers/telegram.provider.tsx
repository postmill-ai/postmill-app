'use client';

import '@neynar/react/dist/style.css';
import React, { FC, useCallback, useEffect, useRef, useState } from 'react';
import { Web3ProviderInterface } from '@postmill-ai/frontend/components/launches/web3/web3.provider.interface';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { makeId } from '@postmill-ai/nestjs-libraries/services/make.is';
import { Input } from '@postmill-ai/react/form/input';
import { Button } from '@postmill-ai/react/form/button';
import copy from 'copy-to-clipboard';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
export const TELEGRAM_WEBHOOK_CONFLICT_CODE = 'telegram_webhook_conflict';

class TelegramWebhookConflictError extends Error {}

export const TelegramProvider: FC<Web3ProviderInterface> = (props) => {
  const { onComplete, nonce } = props;
  const fetch = useFetch();
  const word = useRef(makeId(4));
  const stop = useRef(false);
  const [step, setStep] = useState(false);
  // The connected bot's username, returned by the updates endpoint (Telegram
  // getMe via the resolved org/env bot token) — names the bot in the copy.
  const [botUsername, setBotUsername] = useState('');
  const toaster = useToaster();
  // Telegram's connect poll returns a 409 with this code when the bot already
  // has a webhook (another workspace/deployment's chat bot, or a BYO app).
  // Adding the chat route would break that webhook, so stop polling and show it.
  async function* load() {
    let id = '';
    while (true) {
      const res = await fetch(
        `/integrations/telegram/updates?word=${word.current}${
          id ? `&id=${id}` : ''
        }`
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (body?.code === TELEGRAM_WEBHOOK_CONFLICT_CODE) {
          throw new TelegramWebhookConflictError();
        }
        yield {};
        continue;
      }
      const data = await res.json();
      if (data?.bot?.username) {
        setBotUsername(data.bot.username);
      }
      if (data.lastChatId) {
        id = data.lastChatId;
      }
      yield data;
    }
  }
  const t = useT();

  const loadAll = async () => {
    stop.current = false;
    setStep(true);
    try {
      const generator = load();
      for await (const data of generator) {
        if (stop.current) {
          return;
        }
        if (data.chatId) {
          onComplete(data.chatId, nonce);
          return;
        }
        await timer(2000);
      }
    } catch (err) {
      if (err instanceof TelegramWebhookConflictError) {
        // The bot already has a webhook elsewhere; polling again cannot help.
        // Return to the start of the dialog and explain the conflict.
        stop.current = true;
        setStep(false);
        toaster.show(
          t(
            'telegram_bot_webhook_conflict',
            'This bot already receives chat messages in another workspace or deployment. Telegram allows a bot to either receive chat updates or post to a channel, not both. Create a separate bot with @BotFather for this channel.'
          ),
          'warning'
        );
        return;
      }
      throw err;
    }
  };
  const copyText = useCallback(() => {
    copy(`/connect ${word.current}`);
    toaster.show(t('copied_to_clipboard', 'Copied to clipboard'), 'success');
  }, [t, toaster]);
  useEffect(() => {
    // One-shot fetch on mount so the first screen can already name the bot;
    // the polling loop (after the click) keeps it refreshed.
    fetch(`/integrations/telegram/updates?word=${word.current}`)
      .then((r) => r.json())
      .then((data) => {
        if (data?.bot?.username) {
          setBotUsername(data.bot.username);
        }
      })
      .catch(() => {});
    return () => {
      stop.current = true;
    };
  }, []);
  return (
    <>
      <div className="justify-center items-center flex flex-col pt-[16px]">
        <div>
          {botUsername ? (
            <>
              {t('please_add', 'Please add')} <strong>@{botUsername}</strong>{' '}
              {t(
                'to_your_telegram_group_channel_and_click_here',
                'to your\n          telegram group / channel and click here:'
              )}
            </>
          ) : (
            t(
              'add_the_bot_to_your_telegram_group_channel_and_click_here',
              'Add the bot to your telegram group / channel and click here:'
            )
          )}
        </div>
        {!step ? (
          <div className="w-full mt-[16px]" onClick={loadAll}>
            <div
              className={`cursor-pointer bg-[#2EA6DD] h-[44px] rounded-[4px] flex justify-center items-center text-white gap-[4px]`}
            >
              <svg
                width="51"
                height="22"
                viewBox="0 0 72 63"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                <path
                  d="M71.85 3.00001L60.612 60.378C60.612 60.378 60.129 63 56.877 63C55.149 63 54.258 62.178 54.258 62.178L29.916 41.979L18.006 35.976L2.721 31.911C2.721 31.911 0 31.125 0 28.875C0 27 2.799 26.106 2.799 26.106L66.747 0.70201C66.747 0.70201 68.7 -0.00299041 70.125 9.58803e-06C71.001 9.58803e-06 72 0.37501 72 1.50001C72 2.25001 71.85 3.00001 71.85 3.00001Z"
                  fill="white"
                />
                <path
                  d="M39.0005 49.5147L28.7225 59.6367C28.7225 59.6367 28.2755 59.9817 27.6785 59.9967C27.4715 60.0027 27.2495 59.9697 27.0215 59.8677L29.9135 41.9727L39.0005 49.5147Z"
                  fill="#B0BEC5"
                />
                <path
                  d="M59.691 12.5877C59.184 11.9277 58.248 11.8077 57.588 12.3087L18 35.9997C18 35.9997 24.318 53.6757 25.281 56.7357C26.247 59.7987 27.021 59.8707 27.021 59.8707L29.913 41.9757L59.409 14.6877C60.069 14.1867 60.192 13.2477 59.691 12.5877Z"
                  fill="#CFD8DC"
                />
              </svg>
              <div>{t('connect_telegram', 'Connect Telegram')}</div>
            </div>
          </div>
        ) : (
          <div className="w-full text-center" onClick={copyText}>
            {botUsername
              ? t(
                  'post_connect_word_in_your_channel_as_message_to_bot',
                  'Post /connect {{word}} in your channel, as a message to @{{bot}}:',
                  { word: word.current, bot: botUsername }
                )
              : t(
                  'please_add_the_following_command_in_your_chat',
                  'Please add the following command in your chat:'
                )}
            <div className="mt-[16px] flex">
              <div className="flex-1">
                <Input
                  label=""
                  value={`/connect ${word.current}`}
                  name=""
                  disableForm={true}
                />
              </div>
              <Button>{t('copy', 'Copy')}</Button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
