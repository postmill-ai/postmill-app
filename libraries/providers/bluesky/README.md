# @postmill-ai/provider-bluesky

Bluesky social provider (`social/bluesky@v1`).

## SSRF / VPN egress posture

Every `BskyAgent` and `AtpAgent` is created with the SDK's custom `fetch` hook.
The hook delegates to `SocialAbstract.fetch()` with the Bluesky channel
identifier, applying the SSRF-safe dispatcher, request timeout and retry handling,
and the active per-channel VPN dispatcher.

Image and video downloads, PLC directory lookups, video uploads, and video-job
status polling use the same transport. Connect-time authentication also uses the
SSRF-safe dispatcher; a channel VPN applies when one is active for the integration.
