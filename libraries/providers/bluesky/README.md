# @postmill-ai/provider-bluesky

Bluesky social provider (`social/bluesky@v1`).

## SSRF / VPN egress posture

Every `BskyAgent` and `AtpAgent` is created with the SDK's custom `fetch` hook.
The hook delegates to `SocialAbstract.fetch()` with the Bluesky channel
identifier, applying the SSRF-safe dispatcher, request timeout and retry handling,
and the active per-channel VPN dispatcher.

Callers choose between two levels of checks:

- **SDK/agent traffic** (login, profile, post, comments, video-job polling) —
  URLs are built by the SDK against the configured service. They get the
  connect-time SSRF dispatcher (private-IP blocking, including redirect hops)
  and, when one is active for the integration, per-channel VPN egress.
- **User-influenced media URLs** (image download in post creation, video
  download) — routed through the same channel transport, so VPN egress applies.
  Before fetching, `isSafePublicHttpsUrl(url)` must pass, so a media URL can
  never use plain `http:` or resolve to a private address even without a VPN.
  Media downloads set `validateRedirects`, which repeats that check at every
  manually followed redirect hop while retaining the channel VPN dispatcher and
  dropping credential headers once a hop leaves the original origin.
- **Fixed first-party hosts** (the `video.bsky.app` upload and the
  `plc.directory` DID lookup) — routed through the same channel transport, so
  VPN egress applies. The hosts are constants, so no URL pre-check is needed.
  The `video.bsky.app` upload gets a per-call 5 min timeout instead of the
  default 30 s (large videos over a slow link).
