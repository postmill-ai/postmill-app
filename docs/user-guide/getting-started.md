# Getting Started

This guide walks you through setting up your Postmill account, connecting your first social
channel, and scheduling your first post.

## 1. Register an Account

Visit your Postmill instance and complete the signup form. You will need:

- Your name
- An email address
- A secure password
- Your organization name

After registration, check your email for the activation link. Click it and choose your password to
finish activating your account; it replaces the password you entered when signing up. The first
user of an organization becomes its **Owner** (full access including billing —
see [team roles](./team-and-roles.md)). Depending on how your instance is configured, you may
also be able to sign in with Google, GitHub, or your company's OIDC identity provider.

If registration fails, the error message is shown on the signup form. If you are registering from a team invitation, your account is created inside the
inviting organization instead of a new one — an expired invitation is refused with
**Invitation is invalid or expired** (see [Team & Roles](./team-and-roles.md#accepting-an-invitation)).
The interface language you are using when you sign up is saved as your language preference.

A brand-new organization first lands on the one-time `/setup` wizard, where an owner or admin
connects at least one AI provider before the app opens — see [First-run Setup](./first-run-setup.md).
Moving from another Postmill organization? Owners and admins can choose **Moving from another
Postmill workspace? Import it** near the wizard's welcome message to restore an
[Organization export](./organization-export.md) archive instead.

## 2. Connect Your First Channel

Navigate to **Settings** (`/settings`) and open the **Channels** tab. Postmill supports 45
channels across social media, chat platforms, blogging platforms, and email:

| # | Channel            | Identifier           | Auth Method               |
|---|--------------------|----------------------|---------------------------|
| 1 | X                  | `x`                  | OAuth 1.0a (Consumer Keys) |
| 2 | LinkedIn           | `linkedin`           | OAuth 2.0                 |
| 3 | LinkedIn Page      | `linkedin-page`      | OAuth 2.0                 |
| 4 | Reddit             | `reddit`             | OAuth 2.0                 |
| 5 | Instagram Business | `instagram`          | Facebook OAuth            |
| 6 | Instagram Standalone | `instagram-standalone` | OAuth 2.0 (Instagram Login) |
| 7 | Facebook Page      | `facebook`           | OAuth 2.0                 |
| 8 | Threads            | `threads`            | OAuth 2.0                 |
| 9 | YouTube            | `youtube`            | OAuth 2.0                 |
|10 | Google My Business | `gmb`                | OAuth 2.0                 |
|11 | TikTok             | `tiktok`             | OAuth 2.0                 |
|12 | Pinterest          | `pinterest`          | OAuth 2.0                 |
|13 | Dribbble           | `dribbble`           | OAuth 2.0                 |
|14 | Discord            | `discord`            | Bot Token / Webhook       |
|15 | Slack              | `slack`              | Bot Token / Webhook       |
|16 | Kick               | `kick`               | OAuth 2.0                 |
|17 | Twitch             | `twitch`             | OAuth 2.0                 |
|18 | Mastodon           | `mastodon`           | OAuth 2.0                 |
|19 | Bluesky            | `bluesky`            | App Password              |
|20 | Lemmy              | `lemmy`              | Username + Password       |
|21 | Farcaster          | `wrapcast`           | Warpcast API Key          |
|22 | Telegram           | `telegram`           | Bot Token                 |
|23 | Nostr              | `nostr`              | Private Key (nsec)        |
|24 | VK                 | `vk`                 | OAuth 2.0                 |
|25 | Medium             | `medium`             | API Token                 |
|26 | Dev.to             | `devto`              | API Key                   |
|27 | Hashnode           | `hashnode`           | API Token                 |
|28 | WordPress          | `wordpress`          | Application Password      |
|29 | ListMonk           | `listmonk`           | API Key + Server URL      |
|30 | Moltbook           | `moltbook`           | OAuth 2.0                 |
|31 | Whop               | `whop`               | OAuth 2.0                 |
|32 | Skool              | `skool`              | Browser Extension (cookie)|
|33 | MeWe               | `mewe`               | OAuth 2.0                 |
|34 | Tumblr             | `tumblr`             | OAuth 1.0a                |
|35 | Pixelfed           | `pixelfed`           | OAuth 2.0                 |
|36 | PeerTube           | `peertube`           | OAuth 2.0                 |
|37 | GoToSocial         | `gotosocial`         | Instance OAuth (per-server)|
|38 | Akkoma             | `akkoma`             | Instance OAuth (per-server)|
|39 | Friendica          | `friendica`          | Instance OAuth (per-server)|
|40 | Misskey            | `misskey`            | Instance OAuth (MiAuth)    |
|41 | Sharkey            | `sharkey`            | Instance OAuth (MiAuth)    |
|42 | LINE               | `line`               | Channel Access Token       |
|43 | Matrix             | `matrix`             | Access Token + Homeserver  |
|44 | Discourse          | `discourse`          | API Key                    |
|45 | Odysee             | `odysee`             | lbrynet daemon (self-hosted)|

See [Supported Channels](./supported-channels.md) for the full capability matrix (analytics,
comments, polls, video, carousel, alt text, and more).

### Browser Extension for Skool

Skool uses cookie-based authentication via the Postmill browser extension. Install the extension
from your browser's extension store, then connect your Skool account through the Settings →
Channels page. The extension captures the necessary `client_id` and `auth_token` cookies from your
active Skool session.

## 3. Create and Schedule Your First Post

1. Go to the **Posts** page (`/posts`) — this is your content schedule.
2. Open the **+** create menu in the header and choose **New post**.
3. Select one or more channels you have connected.
4. Write your post content in the text editor.
5. Optionally attach media by dragging files into the upload area or selecting from your media
   library.
6. Choose **Schedule** and pick a publish date and time with the date/time picker, or choose
   **Post now**.
7. Click **Schedule post** to add the post to your queue (or **Post now** to send it immediately).
   **Save draft** keeps it as a draft instead.

Your post appears on the calendar grid at the scheduled time. When the scheduled time arrives, the
Postmill workflow engine publishes it to the selected channels.

## 4. Main Navigation

Postmill is organized into these sections, accessible from the left sidebar:

| Page            | Route           | Purpose                                                |
|-----------------|-----------------|--------------------------------------------------------|
| Home            | `/dashboard`    | Command-center dashboard                               |
| Posts           | `/posts`        | Post schedule (calendar) view for scheduling and managing content|
| Agent           | `/agents`       | AI agent for content generation and automation         |
| Inbox           | `/replies`      | Unified inbox for social comments across all channels  |
| Analytics       | `/analytics`    | Dashboard with overview, channel, post, and best-time metrics |
| Files           | `/files`        | Media library (upload, organize, search)               |
| Media           | `/media`        | Media studios (Designer, AI Designer, provider studios, stock) |
| Brand Studio    | `/brands`       | Brand voice, visual kits, preferred formats, templates, and Knowledge |
| Campaigns       | `/campaigns`    | Campaign folders for grouping posts and analytics      |
| Billing         | `/billing`      | Plans and payment (only when billing is enabled)       |
| Settings        | `/settings`     | Org settings: channels, team, AI, storage, subscription, and more |

## 5. Next Steps

- Customize your timezone in the avatar menu → **Profile** (`/user/me`) — all calendar dates and
  scheduling times respect your selected timezone.
- Change the interface language from the avatar menu → **Language** — the choice is saved to your
  profile and follows you across devices.
- Invite team members from **Settings** → **Team**.
- Configure AI providers in **Settings** → **AI** to enable AI-powered content generation.
- Set up campaigns to organize posts into themed folders: [Campaigns](./campaigns.md).
- Explore the full composer capabilities: [Composer](./composer.md).
- The first time you open Home, Create Post, the Posts calendar, or the Designer start screen, a
  short guided tour points out the main controls. **Skip tour** closes it, ticking **Don't show tours
  again** turns tours off, and the avatar menu → **Replay this page's tour** shows it again.

> Verified against v2.0.0
