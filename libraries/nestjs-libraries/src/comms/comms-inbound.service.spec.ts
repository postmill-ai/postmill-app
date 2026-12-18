import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  COMMS_MESSAGE_MAX_CHARS,
  CommsInboundService,
  CommsInboundEvent,
  splitCommsMessage,
} from './comms-inbound.service';

const EVENT: CommsInboundEvent = {
  configId: 'cfg-1',
  organizationId: 'org-1',
  identifier: 'telegram',
  externalUserId: '777',
  externalChannelId: '777',
  isDirectMessage: true,
  text: 'hello agent',
  messageId: '777:1',
};

describe('CommsInboundService', () => {
  let service: CommsInboundService;
  let configs: any;
  let configService: any;
  let links: any;
  let linkService: any;
  let agentActivity: any;
  let gate: any;
  let notificationService: any;
  let adapter: any;

  beforeEach(() => {
    adapter = {
      sendDirectMessage: vi.fn().mockResolvedValue({}),
      fetchIdentity: vi.fn().mockResolvedValue({ displayName: 'Maya' }),
      pollInbound: vi.fn(),
    };
    configs = {
      getById: vi.fn().mockResolvedValue({
        id: 'cfg-1',
        organizationId: 'org-1',
        syncCursor: 's-1',
      }),
      getEnabledByIdentifier: vi.fn().mockResolvedValue([]),
      updateSyncCursor: vi.fn().mockResolvedValue({ count: 1 }),
    };
    configService = { resolveAdapter: vi.fn().mockResolvedValue(adapter) };
    links = {
      getByExternalUser: vi.fn().mockResolvedValue(null),
      setExternalChannelId: vi.fn().mockResolvedValue({ count: 1 }),
      isOrgMember: vi.fn().mockResolvedValue({ userId: 'user-1' }),
    };
    linkService = { claimCode: vi.fn().mockResolvedValue(null) };
    gate = {
      getPending: vi.fn().mockResolvedValue(null),
      clearPending: vi.fn().mockResolvedValue(undefined),
    };
    agentActivity = {
      generateReply: vi.fn().mockResolvedValue({ text: 'agent says hi', threadId: 'comms:link-1:777' }),
      threadId: vi.fn((linkId: string, key: string) => `comms:${linkId}:${key}`),
      runConfirmedAction: vi.fn().mockResolvedValue({ ok: true, result: { output: ['post-1'] } }),
      recordExchange: vi.fn().mockResolvedValue(undefined),
    };
    notificationService = { notify: vi.fn().mockResolvedValue({ inApp: true }) };
    service = new CommsInboundService(
      configs,
      configService,
      links,
      linkService,
      agentActivity,
      notificationService,
      gate,
    );
  });

  describe('connect-code claims', () => {
    it('claims a bare code, confirms in-chat, and notifies the linked user in-app', async () => {
      linkService.claimCode.mockResolvedValue({ id: 'link-1', userId: 'user-1' });
      const result = await service.process({ ...EVENT, text: ' abcd2345 ' });
      expect(result.handled).toBe('claimed');
      expect(linkService.claimCode).toHaveBeenCalledWith('cfg-1', 'abcd2345', {
        externalUserId: '777',
        externalDisplayName: 'Maya',
        externalChannelId: '777',
      });
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('linked') }),
      );
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserIds: ['user-1'],
          inAppTargetUserId: 'user-1',
          channels: { comms: false },
        }),
      );
    });

    it('recognizes "link CODE" and "/postmill link CODE" forms', async () => {
      linkService.claimCode.mockResolvedValue({ id: 'link-1', userId: 'user-1' });
      await service.process({ ...EVENT, text: 'link ABCD2345' });
      await service.process({ ...EVENT, text: '/postmill link ABCD2345' });
      expect(linkService.claimCode).toHaveBeenCalledTimes(2);
    });

    it('replies with a failure message on an invalid/expired code', async () => {
      const result = await service.process({ ...EVENT, text: 'ABCD2345' });
      expect(result.handled).toBe('claim_failed');
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('invalid') }),
      );
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('does not store a shared channel id when a claim arrives from a channel mention', async () => {
      linkService.claimCode.mockResolvedValue({ id: 'link-1', userId: 'user-1' });
      const result = await service.process({
        ...EVENT,
        identifier: 'slack',
        externalChannelId: 'C0CHANNEL',
        isDirectMessage: false,
        replyToMessageId: '111.222',
        text: 'link abcd2345',
      });

      expect(result.handled).toBe('claimed');
      expect(linkService.claimCode).toHaveBeenCalledWith(
        'cfg-1',
        'abcd2345',
        expect.objectContaining({ externalChannelId: undefined }),
      );
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ replyToMessageId: '111.222' }),
      );
    });
  });

  describe('agent turns', () => {
    it('silently ignores unknown senders', async () => {
      const result = await service.process(EVENT);
      expect(result.handled).toBe('ignored_unknown_sender');
      expect(adapter.sendDirectMessage).not.toHaveBeenCalled();
      expect(agentActivity.generateReply).not.toHaveBeenCalled();
    });

    it('hints the link format to an unknown sender whose message looks like a link attempt', async () => {
      for (const text of [
        '<@U123> link ABCD2345',
        'link ABCD2345 please',
        'ABCD2345 is my code',
        'how do I link?',
      ]) {
        adapter.sendDirectMessage.mockClear();
        const result = await service.process({ ...EVENT, text });
        expect(result.handled).toBe('link_hint_unknown_sender');
        expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            externalUserId: EVENT.externalUserId,
            text: expect.stringContaining('link ABCD2345'),
          }),
        );
      }
      expect(agentActivity.generateReply).not.toHaveBeenCalled();
      expect(linkService.claimCode).not.toHaveBeenCalled();
    });

    it('stays silent for unknown senders whose text merely contains 8-letter words', async () => {
      for (const text of ['see you thursday', 'whatever you say', 'STANDARD payments']) {
        const result = await service.process({ ...EVENT, text });
        expect(result.handled).toBe('ignored_unknown_sender');
      }
      expect(adapter.sendDirectMessage).not.toHaveBeenCalled();
    });

    it('replies statically when agent chat is disabled for the link', async () => {
      links.getByExternalUser.mockResolvedValue({
        id: 'link-1',
        userId: 'user-1',
        agentChatEnabled: false,
        externalChannelId: '777',
      });
      const result = await service.process(EVENT);
      expect(result.handled).toBe('agent_disabled');
      expect(agentActivity.generateReply).not.toHaveBeenCalled();
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('disabled') }),
      );
    });

    it('runs an agent turn as the linked user and replies with its text', async () => {
      links.getByExternalUser.mockResolvedValue({
        id: 'link-1',
        userId: 'user-1',
        agentChatEnabled: true,
        externalChannelId: '777',
      });
      const result = await service.process(EVENT);
      expect(result.handled).toBe('agent_reply');
      expect(agentActivity.generateReply).toHaveBeenCalledWith({
        orgId: 'org-1',
        userId: 'user-1',
        linkId: 'link-1',
        externalThreadKey: '777',
        text: 'hello agent',
      });
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'agent says hi' }),
      );
    });

    it('persists a newly learned channel id on inbound', async () => {
      links.getByExternalUser.mockResolvedValue({
        id: 'link-1',
        userId: 'user-1',
        agentChatEnabled: true,
        externalChannelId: null,
      });
      await service.process(EVENT);
      expect(links.setExternalChannelId).toHaveBeenCalledWith('link-1', '777');
    });

    it('does not re-point the link from a channel @mention, and replies in-thread', async () => {
      links.getByExternalUser.mockResolvedValue({
        id: 'link-1',
        userId: 'user-1',
        agentChatEnabled: true,
        externalChannelId: 'D0DM',
      });
      const result = await service.process({
        ...EVENT,
        identifier: 'slack',
        externalChannelId: 'C0CHANNEL',
        isDirectMessage: false,
        replyToMessageId: '111.222',
        text: '<@UBOT> schedule a post',
      });

      expect(result.handled).toBe('agent_reply');
      expect(links.setExternalChannelId).not.toHaveBeenCalled();
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          externalChannelId: 'C0CHANNEL',
          replyToMessageId: '111.222',
        }),
      );
    });

    it('refuses an agent turn when the linked member is disabled or removed', async () => {
      links.getByExternalUser.mockResolvedValue({
        id: 'link-1',
        userId: 'user-1',
        agentChatEnabled: true,
        externalChannelId: '777',
      });
      // isOrgMember filters disabled=true and missing memberships to null.
      links.isOrgMember.mockResolvedValue(null);
      const result = await service.process(EVENT);
      expect(result.handled).toBe('membership_disabled');
      expect(agentActivity.generateReply).not.toHaveBeenCalled();
      expect(gate.getPending).not.toHaveBeenCalled();
      expect(links.setExternalChannelId).not.toHaveBeenCalled();
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('no longer active') }),
      );
    });
  });

  describe('chat-app confirmations (YES/NO gate)', () => {
    const linked = { id: 'link-1', userId: 'user-1', agentChatEnabled: true, externalChannelId: '777' };
    const pending = {
      confirmationId: 'abc123abc123',
      toolId: 'schedulePostTool',
      args: {},
      orgId: 'org-1',
      userId: 'user-1',
      linkId: 'link-1',
      threadId: 'comms:link-1:777',
      summary: '1 post(s): Schedule on channel int-1',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    };

    beforeEach(() => {
      links.getByExternalUser.mockResolvedValue(linked);
    });

    it.each(['yes', 'Yes please', 'yep', 'ok', 'OK go', 'confirm', 'approve', 'do it'])(
      '"%s" with a pending action: clears it FIRST, runs it, replies with the outcome, no LLM turn',
      async (text) => {
        gate.getPending.mockResolvedValue(pending);
        const order: string[] = [];
        gate.clearPending.mockImplementation(async () => void order.push('clear'));
        agentActivity.runConfirmedAction.mockImplementation(async () => {
          order.push('run');
          return { ok: true, result: { output: ['post-1'] } };
        });

        const result = await service.process({ ...EVENT, text });

        expect(result.handled).toBe('confirmed_action');
        expect(order).toEqual(['clear', 'run']);
        expect(gate.clearPending).toHaveBeenCalledWith('comms:link-1:777');
        expect(agentActivity.runConfirmedAction).toHaveBeenCalledWith({
          orgId: 'org-1',
          userId: 'user-1',
          linkId: 'link-1',
          threadId: 'comms:link-1:777',
          pending,
        });
        expect(agentActivity.generateReply).not.toHaveBeenCalled();
        expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'Done — 1 post(s) created.' }),
        );
        // The model's memory must reflect what happened in code.
        expect(agentActivity.recordExchange).toHaveBeenCalledWith({
          orgId: 'org-1',
          threadId: 'comms:link-1:777',
          userText: text,
          assistantText: expect.stringContaining('[Confirmed: 1 post(s): Schedule on channel int-1]'),
        });
      },
    );

    it('refuses a pending write when the linked member is no longer active', async () => {
      links.isOrgMember.mockResolvedValue(null);
      gate.getPending.mockResolvedValue(pending);
      const result = await service.process({ ...EVENT, text: 'yes' });
      expect(result.handled).toBe('membership_disabled');
      expect(gate.clearPending).not.toHaveBeenCalled();
      expect(agentActivity.runConfirmedAction).not.toHaveBeenCalled();
      expect(agentActivity.generateReply).not.toHaveBeenCalled();
    });

    it('falls back to a persistent in-app notice when the outcome reply cannot be sent', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({
        ok: true,
        result: { output: ['post-1'] },
      });
      adapter.sendDirectMessage.mockRejectedValueOnce(new Error('429 rate limited'));

      const result = await service.process({ ...EVENT, text: 'yes' });

      expect(result.handled).toBe('confirmed_action');
      expect(notificationService.notify).toHaveBeenCalledWith({
        orgId: 'org-1',
        category: 'agent',
        title: 'Chat action completed',
        message: expect.stringContaining('Done — 1 post(s) created.'),
        link: '/agents/comms:link-1:777',
        metadata: { threadId: 'comms:link-1:777', toolId: 'schedulePostTool' },
        targetUserIds: ['user-1'],
        inAppTargetUserId: 'user-1',
        override: true,
        channels: { inApp: true, email: false, push: false, comms: false },
      });
      // The model's memory records that chat delivery failed but the user was
      // still notified, so the next turn does not re-announce the action.
      expect(agentActivity.recordExchange).toHaveBeenCalledWith({
        orgId: 'org-1',
        threadId: 'comms:link-1:777',
        userText: 'yes',
        assistantText: expect.stringContaining('an in-app notification was sent instead'),
      });
    });

    it('sends a failure notice when a failed confirmed action cannot reply in chat', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({
        ok: false,
        error: 'the action failed — please try again from the app',
      });
      adapter.sendDirectMessage.mockRejectedValueOnce(new Error('provider outage'));

      const result = await service.process({ ...EVENT, text: 'yes' });

      expect(result.handled).toBe('confirmed_action_failed');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'agent',
          title: 'Chat action failed',
          message: expect.stringContaining("didn't go through"),
        }),
      );
    });

    it('treats a tool error payload as a failure in the fallback notice', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({
        ok: true,
        result: { errors: 'x: too long' },
      });
      adapter.sendDirectMessage.mockRejectedValueOnce(new Error('provider outage'));

      await service.process({ ...EVENT, text: 'yes' });

      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Chat action failed',
          message: expect.stringContaining('Not done — x: too long'),
        }),
      );
    });

    it('still resolves and flags the silence when the fallback notice fails too', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({
        ok: true,
        result: { output: ['post-1'] },
      });
      adapter.sendDirectMessage.mockRejectedValue(new Error('provider outage'));
      notificationService.notify.mockRejectedValue(new Error('db down'));

      const result = await service.process({ ...EVENT, text: 'yes' });

      expect(result.handled).toBe('confirmed_action');
      const note = agentActivity.recordExchange.mock.calls[0][0].assistantText as string;
      expect(note).toContain('The user was not notified');
      expect(note).toContain('should not retry it');
    });

    it('flags the silence when notify stored no in-app row', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({
        ok: true,
        result: { output: ['post-1'] },
      });
      adapter.sendDirectMessage.mockRejectedValueOnce(new Error('provider outage'));
      // The linked user is not an active org member, so notify resolves
      // without storing the forced in-app row.
      notificationService.notify.mockResolvedValue({ inApp: false });

      const result = await service.process({ ...EVENT, text: 'yes' });

      expect(result.handled).toBe('confirmed_action');
      expect(notificationService.notify).toHaveBeenCalledWith(
        expect.objectContaining({ override: true, targetUserIds: ['user-1'] }),
      );
      const note = agentActivity.recordExchange.mock.calls[0][0].assistantText as string;
      expect(note).toContain('The user was not notified');
      expect(note).not.toContain('an in-app notification was sent instead');
    });

    it('does not send a fallback notice when the outcome reply lands', async () => {
      gate.getPending.mockResolvedValue(pending);
      await service.process({ ...EVENT, text: 'yes' });
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    it('reports a failed confirmed action without leaking internals', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({ ok: false, error: 'the action failed — please try again from the app' });
      const result = await service.process({ ...EVENT, text: 'yes' });
      expect(result.handled).toBe('confirmed_action_failed');
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining("didn't go through") }),
      );
    });

    it('summarises tool errors returned by a confirmed run as "Not done"', async () => {
      gate.getPending.mockResolvedValue(pending);
      agentActivity.runConfirmedAction.mockResolvedValue({ ok: true, result: { errors: 'x: too long' } });
      await service.process({ ...EVENT, text: 'yes' });
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Not done — x: too long' }),
      );
    });

    it.each(['no', 'No thanks', 'nope', 'cancel', 'stop', 'abort'])(
      '"%s" with a pending action: clears it and replies Cancelled, nothing runs',
      async (text) => {
        gate.getPending.mockResolvedValue(pending);
        const result = await service.process({ ...EVENT, text });
        expect(result.handled).toBe('cancelled_action');
        expect(gate.clearPending).toHaveBeenCalledWith('comms:link-1:777');
        expect(agentActivity.runConfirmedAction).not.toHaveBeenCalled();
        expect(agentActivity.generateReply).not.toHaveBeenCalled();
        expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'Cancelled — nothing was done.' }),
        );
        expect(agentActivity.recordExchange).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: 'comms:link-1:777',
            userText: text,
            assistantText: expect.stringContaining('[Cancelled:'),
          }),
        );
      },
    );

    it('any other text with a pending action: normal agent turn, action kept', async () => {
      gate.getPending.mockResolvedValue(pending);
      const result = await service.process({ ...EVENT, text: 'actually make it 11am' });
      expect(result.handled).toBe('agent_reply');
      expect(gate.clearPending).not.toHaveBeenCalled();
      expect(agentActivity.runConfirmedAction).not.toHaveBeenCalled();
      expect(agentActivity.generateReply).toHaveBeenCalled();
    });

    it('"yes" with nothing pending is just a normal message', async () => {
      const result = await service.process({ ...EVENT, text: 'yes' });
      expect(result.handled).toBe('agent_reply');
      expect(agentActivity.runConfirmedAction).not.toHaveBeenCalled();
      expect(agentActivity.generateReply).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'yes' }),
      );
    });

    it('splits a long approval across messages so the full post is delivered', async () => {
      const summary = 'x'.repeat(COMMS_MESSAGE_MAX_CHARS * 2 + 10);
      agentActivity.generateReply.mockResolvedValue({
        text: 'Here is the plan.',
        threadId: 'comms:link-1:777',
        pendingConfirmation: { toolId: 'schedulePostTool', summary },
      });
      await service.process({ ...EVENT, text: 'schedule a post' });

      const chunks = adapter.sendDirectMessage.mock.calls.map(
        (call: any[]) => call[0].text as string,
      );
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => chunk.length <= COMMS_MESSAGE_MAX_CHARS)).toBe(true);
      expect(chunks.join('')).toBe(
        `Here is the plan.\n\nAction: ${summary}\nReply YES to confirm or NO to cancel.`,
      );
      expect(chunks[chunks.length - 1]).toContain('Reply YES to confirm or NO to cancel.');
    });

    it('clears a parked approval and tells the user when it cannot be fully delivered', async () => {
      const summary = 'x'.repeat(COMMS_MESSAGE_MAX_CHARS * 2 + 10);
      agentActivity.generateReply.mockResolvedValue({
        text: 'Here is the plan.',
        threadId: 'comms:link-1:777',
        pendingConfirmation: { toolId: 'schedulePostTool', summary },
      });
      adapter.sendDirectMessage
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('429 rate limited'));

      const result = await service.process({ ...EVENT, text: 'schedule a post' });

      expect(gate.clearPending).toHaveBeenCalledWith('comms:link-1:777');
      expect(result.handled).toBe('agent_reply_undelivered');
      // Two approval chunks (the second rejected) plus one short notice.
      expect(adapter.sendDirectMessage).toHaveBeenCalledTimes(3);
      const notice = adapter.sendDirectMessage.mock.calls[2][0].text as string;
      expect(notice).toContain('Postmill web app');
      expect(notice).not.toContain(summary);
      expect(notice.length).toBeLessThanOrEqual(COMMS_MESSAGE_MAX_CHARS);
      // The model's memory records what the user actually received; the user
      // turn is already there from the agent call.
      expect(agentActivity.recordExchange).toHaveBeenCalledWith({
        orgId: 'org-1',
        threadId: 'comms:link-1:777',
        assistantText: expect.stringContaining('[Approval not delivered: schedulePostTool]'),
      });
      expect(agentActivity.recordExchange.mock.calls[0][0]).not.toHaveProperty('userText');
    });

    it('still records the dropped approval when even the failure notice cannot be sent', async () => {
      agentActivity.generateReply.mockResolvedValue({
        text: 'Here is the plan.',
        threadId: 'comms:link-1:777',
        pendingConfirmation: { toolId: 'deletePost', summary: 'x'.repeat(COMMS_MESSAGE_MAX_CHARS * 2) },
      });
      adapter.sendDirectMessage.mockRejectedValue(new Error('provider outage'));

      const result = await service.process({ ...EVENT, text: 'delete it' });

      expect(result.handled).toBe('agent_reply_undelivered');
      expect(gate.clearPending).toHaveBeenCalledWith('comms:link-1:777');
      expect(agentActivity.recordExchange).toHaveBeenCalledWith({
        orgId: 'org-1',
        threadId: 'comms:link-1:777',
        assistantText: expect.stringContaining('[Approval not delivered: deletePost]'),
      });
      // The note must not claim the user was told when the notice failed too;
      // it has to prompt the next turn to surface the drop instead.
      const note = agentActivity.recordExchange.mock.calls[0][0].assistantText as string;
      expect(note).not.toContain('The user was told');
      expect(note).toContain('The user was not notified');
      expect(note).toContain('Tell them');
    });

    it('always appends the exact parked action + YES/NO prompt when the turn parked something', async () => {
      agentActivity.generateReply.mockResolvedValue({
        text: 'I will schedule that post tomorrow at 10:00.',
        threadId: 'comms:link-1:777',
        pendingConfirmation: { toolId: 'schedulePostTool', summary: '1 post(s): Schedule on channel int-1 at 2026-09-15T10:00:00Z (UTC) — "hi"' },
      });
      await service.process({ ...EVENT, text: 'schedule a post' });
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text:
            'I will schedule that post tomorrow at 10:00.\n\nAction: 1 post(s): Schedule on channel int-1 at 2026-09-15T10:00:00Z (UTC) — "hi"\nReply YES to confirm or NO to cancel.',
        }),
      );
    });

    it("strips the model's own YES/NO sentence so the prompt appears once", async () => {
      agentActivity.generateReply.mockResolvedValue({
        text: 'Here is the plan. Please reply YES to confirm or NO to cancel.',
        threadId: 'comms:link-1:777',
        pendingConfirmation: { toolId: 'schedulePostTool', summary: 's' },
      });
      await service.process({ ...EVENT, text: 'schedule a post' });
      expect(adapter.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Here is the plan.\n\nAction: s\nReply YES to confirm or NO to cancel.' }),
      );
    });

    it('an unlinked sender saying "yes" is still ignored (no gate lookup)', async () => {
      links.getByExternalUser.mockResolvedValue(null);
      const result = await service.process({ ...EVENT, text: 'yes' });
      expect(result.handled).toBe('ignored_unknown_sender');
      expect(gate.getPending).not.toHaveBeenCalled();
    });
  });

  describe('splitCommsMessage', () => {
    it('returns a short message unchanged', () => {
      expect(splitCommsMessage('short')).toEqual(['short']);
      expect(splitCommsMessage('')).toEqual(['']);
    });

    it('preserves every character when splitting and prefers line breaks', () => {
      const line = `${'a'.repeat(100)}\n`;
      const text = line.repeat(30);
      const chunks = splitCommsMessage(text);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= COMMS_MESSAGE_MAX_CHARS)).toBe(true);
    });

    it('splits an unbroken string at the limit', () => {
      const text = 'b'.repeat(COMMS_MESSAGE_MAX_CHARS + 25);
      const chunks = splitCommsMessage(text);
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toHaveLength(COMMS_MESSAGE_MAX_CHARS);
      expect(chunks.join('')).toBe(text);
    });
  });

  describe('pollConfig / commitSyncCursor (matrix)', () => {
    it('polls from the stored cursor, returns the new one, and filters non-messages', async () => {
      adapter.pollInbound.mockResolvedValue({
        messages: [
          { kind: 'message', externalUserId: '@a:hs', text: 'hi', messageId: '$1' },
          { kind: 'ignore' },
        ],
        nextCursor: 's-2',
      });
      const result = await service.pollConfig('org-1', 'cfg-1', 'matrix');
      expect(adapter.pollInbound).toHaveBeenCalledWith('s-1');
      expect(configs.updateSyncCursor).not.toHaveBeenCalled();
      expect(result.messages).toHaveLength(1);
      expect(result.nextCursor).toBe('s-2');
    });

    it('returns no nextCursor when the cursor did not advance', async () => {
      adapter.pollInbound.mockResolvedValue({ messages: [], nextCursor: 's-1' });
      const result = await service.pollConfig('org-1', 'cfg-1', 'matrix');
      expect(result).toEqual({ messages: [], nextCursor: undefined });
    });

    it('commits the cursor scoped to the organization', async () => {
      await service.commitSyncCursor('org-1', 'cfg-1', 's-2');
      expect(configs.updateSyncCursor).toHaveBeenCalledWith('cfg-1', 's-2', 'org-1');
    });

    it('refuses a config from another org', async () => {
      configs.getById.mockResolvedValue({ id: 'cfg-1', organizationId: 'other-org' });
      const result = await service.pollConfig('org-1', 'cfg-1', 'matrix');
      expect(result).toEqual({ messages: [], nextCursor: undefined });
      expect(adapter.pollInbound).not.toHaveBeenCalled();
    });
  });
});
