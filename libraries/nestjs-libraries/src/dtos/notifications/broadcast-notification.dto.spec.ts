import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { BroadcastNotificationDto } from './notification-preference.dto';

// Mirrors the global ValidationPipe in apps/backend/src/main.ts. The broadcast
// endpoint has no route-level pipe, so this is the configuration that decides
// whether the Settings → Broadcast form can submit at all.
const PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true } as const;

const validatePayload = async (payload: Record<string, unknown>) =>
  validate(plainToInstance(BroadcastNotificationDto, payload), PIPE_OPTIONS);

// The exact body apps/frontend/src/components/settings/broadcast/broadcast.tab.tsx
// sends when an admin leaves every default in place and submits a valid message.
const uiPayload = {
  title: 'Scheduled maintenance',
  message: 'The app will be read-only tonight from 22:00 to 23:00 UTC.',
  type: 'info',
  targetRoles: [],
  channels: { email: true, push: false, inApp: true },
};

describe('BroadcastNotificationDto under the global validation pipe', () => {
  it('accepts the payload the broadcast form submits', async () => {
    expect(await validatePayload(uiPayload)).toHaveLength(0);
  });

  it.each(['info', 'warning', 'announcement'])(
    'accepts the %s broadcast type offered by the form',
    async (type) => {
      expect(await validatePayload({ ...uiPayload, type })).toHaveLength(0);
    }
  );

  it('rejects an unknown broadcast type instead of passing it through', async () => {
    const errors = await validatePayload({ ...uiPayload, type: 'critical' });

    expect(errors.map((error) => error.property)).toContain('type');
  });

  it('still accepts a payload that omits type (API clients)', async () => {
    const { type: _type, ...withoutType } = uiPayload;

    expect(await validatePayload(withoutType)).toHaveLength(0);
  });
});
