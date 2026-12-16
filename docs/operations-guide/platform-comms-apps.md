# Platform Comms Apps

**Comms channels** (Slack, Telegram, Discord, Matrix, LINE) are Postmill's
chat surface: org members talk to the Postmill agent in a DM or channel, and
Postmill delivers notifications (post published, post failed, …) to the
connected chat.

Every comms provider can be connected two ways:

1. **Platform app (default, this page)** — the operator sets the Postmill
   platform app's credentials in the deployment environment (`.env` / Docker
   Compose). Every organization then connects with one click ("Use the
   Postmill app", or "Connect with Slack" OAuth). The comms side **reuses the
   same platform apps already configured for posting channels** — see
   [Platform Channel Apps](./platform-channel-apps.md); no new vendor apps are
   needed, only a few extra values and scopes.
2. **Advanced (own app)** — collapsed in the connect dialog; the org creates
   its own bot/app and pastes its credentials, exactly like the manual per-org
   flow. See [Own app (Advanced)](#own-app-advanced).

Unlike posting channels, where each org connects its own accounts, ONE
platform app/bot serves ALL organizations on comms. Postmill routes inbound
messages to the right org: Slack by workspace `team_id`, Discord by guild,
Telegram and LINE by the linked user (one-time connect code).

## Webhook URLs and restarts

Provider webhooks always point at the public backend:

```
https://<backend>/webhooks/comms/platform/<provider>
```

(e.g. `https://postmill.example.com/api/webhooks/comms/platform/slack`).
**Prerequisite:** `NEXT_PUBLIC_BACKEND_URL` must be the public backend URL
that the providers can reach — Slack, Discord, and LINE push events to
webhooks under it. Telegram's webhook auto-registers on connect; Matrix needs
no webhook at all (Postmill polls).

Comms env vars enter `process.env` when the **backend boots** — restart the
backend after editing `.env`.

## Slack

Comms reuses the Postmill Slack app from [Platform Channel Apps →
Slack](./platform-channel-apps.md#slack) — `SLACK_ID` / `SLACK_SECRET` are
already set. Chat additionally needs DM scopes, event subscriptions, and the
app's Signing Secret.

1. Open [Slack API: Your Apps](https://api.slack.com/apps) and pick the
   Postmill app.
2. Under **OAuth & Permissions → Redirect URLs**, add
   `https://<backend>/settings/comms/oauth/slack/callback` (the comms
   callback is separate from the posting channel's
   `/integrations/social/slack` redirect).
3. Under **OAuth & Permissions → Bot Token Scopes**, add `chat:write`,
   `im:write`, `im:history`, `app_mentions:read` (keep the existing posting
   scopes), and reinstall the app to the workspace when prompted.
4. Under **App Home → Show Tabs**, enable the **Messages tab** and tick
   **"Allow users to send Slash commands and messages from the messages tab"**
   — without it Slack shows "Sending messages to this app has been turned
   off" and users cannot DM the bot.
5. Under **Settings → Socket Mode**, make sure it is **OFF**. Postmill
   receives Slack events over HTTP at the Request URL below; with Socket Mode
   on, Slack delivers events only over its websocket and **never calls the
   Request URL** — every DM is silently dropped, nothing reaches the backend,
   and the Event Subscriptions page hides the Request URL field entirely.
6. Under **Event Subscriptions**, enable events, set the **Request URL** to
   `https://<backend>/webhooks/comms/platform/slack` — it must show
   **Verified** (Slack sends a signed `url_verification` challenge; a red
   error here means the Signing Secret below is not yet set or is from a
   different app) — and under **Subscribe to bot events** add `message.im`
   (DMs) and `app_mention` (channel @mentions). Save, and reinstall the app if
   Slack prompts for it.
7. Under **Basic Information**, copy the **Signing Secret**:

```yaml
SLACK_SIGNING_SECRET: '<your-signing-secret>'   # NEW for comms
```

8. Restart the backend.

::: tip Verifying delivery
The backend logs every hit on the webhook before signature verification
(`slack platform webhook hit: <n> bytes`, then `challenge` / `message` /
`signature verification failed — 401`), so `journalctl` tells you within one
DM whether Slack is calling at all, whether the secret matches, and how the
message was handled (`comms inbound slack … → claimed` /
`agent_reply`).
:::

**Org flow:** the org clicks **Connect with Slack** and installs the app into
their workspace via OAuth — one Slack workspace per org. Inbound messages are
routed to the org by the workspace's `team_id`. For workspaces other than the
app's own, **Manage Distribution → Activate Public Distribution** must be
enabled on the Slack app (same requirement as posting channels).

## Discord

Comms reuses the Postmill Discord application and bot from [Platform Channel
Apps → Discord](./platform-channel-apps.md#discord) — `DISCORD_CLIENT_ID` /
`DISCORD_CLIENT_SECRET` / `DISCORD_BOT_TOKEN` are already set. Chat
additionally needs the app's Public Key and an Interactions Endpoint.

1. Open the [Discord Developer Portal](https://discord.com/developers/applications)
   and pick the Postmill application.
2. Under **General Information**, copy the **Public Key**:

```yaml
DISCORD_PUBLIC_KEY: '<your-public-key>'   # NEW for comms
```

3. On the same page, set the **Interactions Endpoint URL** to
   `https://<backend>/webhooks/comms/platform/discord`.
4. Restart the backend.

**Org flow:** the org clicks **Use the Postmill app**. The platform bot must
be invited to their server — the same bot invite as for posting channels —
with write access to the target channel. Inbound messages are routed to the
org by guild.

## Telegram

Comms needs a **dedicated** bot — never the posting bot. Telegram lets a bot
receive updates through either a webhook or `getUpdates`, never both: pointing
the comms webhook at `TELEGRAM_TOKEN` silently stops channel connect and
comment sync from polling that bot.

1. In Telegram, start a chat with [@BotFather](https://t.me/botfather).
2. Send `/newbot` and follow the prompts to create a second bot for chat.
3. Copy the API token BotFather gives you:

```yaml
TELEGRAM_COMMS_TOKEN: '123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-4rI'
```

4. Restart the backend.

> **Upgrading from v1.6.0?** Telegram comms previously reused
> `TELEGRAM_TOKEN`. Create the dedicated bot, set `TELEGRAM_COMMS_TOKEN`, then
> reconnect Telegram in **Settings → Comms**. The stale webhook is removed
> from the posting bot automatically the next time channel connect or comment
> sync polls it. Members who were already linked must then open the new chat
> bot in Telegram and press **Start** (or send it any message, for example a
> fresh code from **Regenerate code**). A Telegram bot cannot message someone
> who has never started it, so their notifications pause until they do.

**Org flow:** the org member clicks **Use the Postmill app**, copies their
one-time connect code from **Settings → Comms**, and sends it to the chat bot
in a DM. Postmill links that Telegram user to the org member; agent chat and
notifications land in the DM. Posting channels keep using `TELEGRAM_TOKEN`
and a different bot. The bot only reads private chats: messages in groups,
supergroups and channels — including connect codes posted there — are
ignored. If a link was claimed in a group before this restriction, delete it
in **Settings → Comms** and re-link from a DM; Postmill will not deliver to the
group.

## LINE

Comms reuses the Messaging API channel from [Platform Channel Apps →
LINE](./platform-channel-apps.md#line) — `LINE_CHANNEL_ACCESS_TOKEN` is
already set. Chat additionally needs the channel secret for webhook signature
verification.

1. Open the [LINE Developers console](https://developers.line.biz/console/)
   and pick the Messaging API channel.
2. Under **Basic settings**, copy the **Channel secret**:

```yaml
LINE_CHANNEL_SECRET: '<your-channel-secret>'   # NEW for comms
```

3. On the **Messaging API** tab, set the **Webhook URL** to
   `https://<backend>/webhooks/comms/platform/line` and enable **Use
   webhook**.
4. Restart the backend.

**Org flow:** the org member clicks **Use the Postmill app**, adds the LINE
Official Account as a friend, and links it with the one-time connect code
from **Settings → Comms**.

## Matrix

There is **no Matrix platform app** — Matrix is always configured per org from
the Advanced section: the org provides a `homeserverUrl` and an `accessToken`
for a bot user on any Matrix homeserver. Postmill **polls** the homeserver
(no webhook), so no operator env vars or portal setup are involved.

To create the bot user and obtain an access token:

1. Pick the homeserver the bot will live on (any Matrix homeserver — e.g.
   matrix.org or your own).
2. Register a dedicated bot account on it (e.g. `@postmill-bot:example.org`).
3. Log in as the bot once with [Element](https://app.element.io/): sign in
   with the bot's credentials, then copy the token from **Settings → Help &
   About → Advanced → Access Token**.
4. In Postmill, open the Matrix comms connect dialog → **Advanced** and paste
   the **homeserver URL** (`https://matrix.example.org`) and the **access
   token**.

Keep the token secret — it grants full access to the bot account.

## Env var summary

The full comms credential set. The four marked **NEW** are in addition
to the posting-channel platform apps.

| Variable | Provider | Purpose | Where found |
|----------|----------|---------|-------------|
| `SLACK_ID` / `SLACK_SECRET` | Slack | OAuth install of the platform app (shared with posting channels) | api.slack.com → app → Basic Information |
| `SLACK_SIGNING_SECRET` **(NEW)** | Slack | Verifies inbound event-webhook signatures | api.slack.com → app → Basic Information |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Discord | OAuth identity (shared with posting channels) | discord.com/developers → app → OAuth2 |
| `DISCORD_BOT_TOKEN` | Discord | Bot token for agent replies and notifications (shared with posting channels) | discord.com/developers → app → Bot |
| `DISCORD_PUBLIC_KEY` **(NEW)** | Discord | Verifies inbound interaction-webhook signatures | discord.com/developers → app → General Information |
| `TELEGRAM_TOKEN` | Telegram | **Posting bot** token — the entire credential for channels | @BotFather |
| `TELEGRAM_COMMS_TOKEN` **(NEW)** | Telegram | **Dedicated chat bot** token for comms — never the posting bot | @BotFather |
| `LINE_CHANNEL_ACCESS_TOKEN` | LINE | Messaging API channel access token (shared with posting channels) | LINE Developers console → channel → Messaging API |
| `LINE_CHANNEL_SECRET` **(NEW)** | LINE | Verifies inbound webhook signatures | LINE Developers console → channel → Basic settings |
| — | Matrix | No platform env vars — per-org `homeserverUrl` + `accessToken` | any Matrix homeserver (see above) |

## Own app (Advanced)

Every provider can instead be configured **per org** with the org's own
bot/app from the Advanced section of the connect dialog. In that mode the
webhook URL shown in the dialog is **org-unique** and must be pasted into the
org's own app (Slack Event Subscriptions Request URL, Discord Interactions
Endpoint URL, LINE Webhook URL). A per-org config always wins over the
platform app. Matrix, having no platform app, is always configured this way.

**Telegram:** chat cannot use a bot token that any workspace on this
installation uses as a posting-channel bot. Channel connect and comment sync
poll with `getUpdates`, and Telegram refuses that while a webhook is set.
Saving a chat bot whose token matches a Telegram channel bot in another
workspace on this instance is rejected with `telegram_bot_in_use_by_channel`;
saving a channel bot whose token matches this or another workspace's chat bot
is rejected with `telegram_bot_in_use_by_comms`. Both messages are translated
in the settings dialog. Two posting channels may share a bot; only
channel-vs-chat reuse is refused. A bot shared with a separate deployment
cannot be seen by the save-time check: its `getUpdates` conflict appears in
the channel connect dialog (`telegram_webhook_conflict`) instead of polling
silently. Postmill also detaches a stale webhook from a bot that was connected
before this guard existed, but only when that webhook is this org's own comms
route — a bot shared with another org or deployment keeps its webhook.
Create a separate bot with @BotFather for chat.

## Related

- [Platform Channel Apps](./platform-channel-apps.md) — the posting-channel
  platform apps the comms apps reuse
- [Configuration](./configuration.md#channel-oauth-apps-platform-click-connect) — the full env var table

> Verified against v1.7.0
