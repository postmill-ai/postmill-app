# First-run setup

> Verified against v1.7.0

When a brand-new organization is created, Postmill shows a one-time onboarding wizard at **`/setup`**. It takes about five minutes and has four steps:

1. **Connect your accounts** — optional: connect the social channels you want to publish to.
2. **Your brand** — optional: add your brand name, main logo, and colours using the same Brand Kit as Brand Studio.
3. **Turn on AI (required)** — connect and activate at least one AI provider.
4. **Extras (optional)** — open only the sections you need: AI images & video, Content packs, or Advanced options for Storage, Short links, and VPN.

The wizard reuses the same [Settings](./settings.md) and Brand Studio panels you will see later, so anything skipped can be configured afterward. **Step n of 4** appears on desktop and mobile, and the AI step has a text **Required** badge.

Only a workspace owner or admin can finish setup. A member who opens `/setup` is sent to the dashboard instead, with a note that the workspace owner or an admin still needs to finish setup. That note disappears after setup is complete.

Choose **Skip** on either optional early step, or leave any Extras section collapsed. On the last step, **Skip extras** finishes without adding optional providers. The AI step cannot be skipped.

## Setup guide

Select **Setup guide** in the top-right header to open help beside the current step without leaving the wizard. The guide explains what the step is for and gives a short numbered checklist. It changes when you move to another step. On a narrow screen, the guide takes the place of the visible step until you close it; your entries remain intact.

The AI guide also explains how to get a developer API key and what affects provider costs. Every guide includes **Contact support** and **Read the full guide** links.

## Moving from another workspace

Import is not a setup step. Organization owners and admins can select **Moving from another Postmill workspace? Import it** near the welcome message to open the import panel. It is not shown to members, or to platform super admins without an owner/admin membership in this organization.

Select the [Organization export](./organization-export.md) ZIP, enter the archive passphrase (at least 12 characters), and choose **Upload and verify archive**. Once the archive is verified, a summary shows the source organization and any files that were already missing at export. Choose **Import organization** to start the background import.

Keep the page open — when the import finishes, setup is marked complete and you are taken to the dashboard, so the remaining steps are not needed. If verification is interrupted, **Retry verification** resumes without re-uploading.

Only an organization owner or admin can import, and only into an empty organization whose setup is not yet complete. See [Organization export](./organization-export.md) for what is and is not restored.

## Your brand

Enter a brand name and optionally choose a main logo and colours. **Continue** saves the Brand Kit before moving on. If you leave the step untouched or choose **Skip**, Postmill does not create a brand. If a Brand Kit already exists, the step edits that kit without removing its other visual settings.

Brand Kits depend on your plan and permissions. If they are unavailable, skip this optional step and review your plan or ask an administrator later.

## Turn on AI

Postmill uses AI to help write posts, replies, and media descriptions, so this step needs an API key from an AI provider. The key is stored encrypted, and you can change or remove the provider at any time in **Settings**.

- **How do I get a key? (2 min)** next to the step title jumps to a short **Get a free Google Gemini key** guide with numbered steps, a **Get my key** link, and a **What will it cost?** note.
- Under **Use my own AI key**, the list starts with Google Gemini, marked **Not sure? Start here**; **Free tier available** marks providers that offer a free tier. Choose **Other providers** to see and search the rest. Each provider's technical capability details are under **More details**.
- A provider's form shows a **Where do I get my API key?** link to that provider's API-keys page and, where available, a **Docs** link and a **What will it cost?** note. A chat subscription such as ChatGPT Plus or Claude Pro does not include a developer API key — the step shows this warning before you pick a provider.
- If a pasted key doesn't match the provider's usual prefix, a non-blocking warning asks you to double-check it.
- Saving tests the connection first. If the test fails, nothing is saved and the provider's actual error (for example, an invalid API key) is shown; **Save anyway** stores the configuration regardless.

The first provider you save is activated automatically, which unlocks **Continue**. The next step is **Extras (optional)**.

## Extras

Every section is optional and starts collapsed, so its providers are not loaded until you open it:

- **AI images & video** — connect media-generation providers.
- **Content packs** — choose premium stock media or keep the free defaults.
- **Advanced (optional)** — separately open **Storage**, **Short links**, or **VPN**. Local storage is already enabled.

## Finishing setup

On Extras, **Finish setup** and **Skip extras** become available only after an AI provider is active. Finishing marks the workspace setup as complete and opens the dashboard.

The organization does not see the wizard again, even if the AI provider is later removed. Opening `/setup` afterward returns you to the dashboard. If a channel or provider sends you to an external authorization page, the wizard returns you to the same step afterward.

After finishing setup, the dashboard onboarding checklist nudges you to connect any optional providers you skipped. The checklist and the wizard are separate surfaces and coexist.

For the technical gate, API, and data-model reference, see [Setup Gate in the developer documentation](../developer-docs/setup-gate.md).
