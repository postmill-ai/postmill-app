# Organization export

Organization owners can download a restorable archive from **Settings → Organization → Export organization**.

1. Enter a passphrase of at least 12 characters. Use a password manager to keep it safe.
2. Select **Create organization export** and wait for the job to complete.
3. Select **Create download link**, then **Download archive**. The link works once and expires after five minutes.

The archive contains organization configuration, members, designs, posts, provider settings, file bytes, and uploaded custom brand fonts. Provider credentials are encrypted with your passphrase. Billing entitlements, passwords, sessions, API keys, OAuth grants (including the Template Store connection), and background runtime state (including Template Store submissions) are not included. New exports use the v1.1 format; the importer also accepts existing v1 archives.

**The passphrase cannot be recovered.** You need it to import the archive. Do not send it with the ZIP file.

Archives are deleted from the server 24 hours after the export finishes. Create a new export if yours expires. Export does not change the source organization or its integrations.

## Import into a new organization

On a new, empty organization, select **Moving from another Postmill workspace? Import it** on the setup page before connecting channels, adding a brand or configuring an LLM. Select the ZIP and enter the same passphrase, then choose **Upload and verify archive**. After verification, choose **Import organization** to start the background import and wait for the workspace to open. If verification is interrupted by a temporary server problem, choose **Retry verification** to continue without uploading the ZIP again.

Import is available only to an owner or admin of an empty organization whose setup is incomplete; the signup-created Local Storage row does not count as existing content. File and custom-font bytes are copied into the destination's platform storage. On hosted billing plans the import is rejected before anything is written if those bytes would exceed the organization's effective storage limit (plan, storage add-ons, and admin overrides); self-hosted instances without billing are not metered. Custom roles are restored. An admin can import only custom roles whose permissions the admin also holds: if any archive role grants more, the import fails with an error naming that role, nothing is imported, and the ZIP must be uploaded again by an owner. Active members receive standard team invitations sent by the importing owner or admin—nobody is joined automatically, and disabled memberships are not invited. If an imported role is above what the importer can assign, that member is not invited; the skipped invitation is listed in the job result for an owner to send. Historical authorship is assigned to the destination organization owner. Per-user activity is collapsed onto the destination organization owner—when several members reacted to a note with the same emoji or opened the same design, the import keeps one row—and chat-app user links are not imported, so members reconnect them from Settings. Channels, providers, sharing and automation remain disabled for review. Files that were already missing at export are reported and their references are cleared; missing custom-font entries are removed. Video thumbnails are regenerated at the destination. Keep the passphrase out of screenshots, tickets, and messages.

> Verified against v2.0.0
