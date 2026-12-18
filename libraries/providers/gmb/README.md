# @postmill-ai/provider-gmb

Google My Business (Business Profile) social provider (`social/gmb@v1`).

## SSRF / VPN egress posture

The official `googleapis` OAuth2 client is configured with a Gaxios
`fetchImplementation` that delegates to the channel-aware raw transport. OAuth
token exchange and refresh, token-info calls, and identity lookups all use that
transport.

The raw transport applies the SSRF-safe dispatcher, request timeout, and active
per-channel VPN dispatcher while returning non-2xx responses to Gaxios for its
normal API error handling. Business Profile posting, account, location, media,
and analytics REST calls already use `SocialAbstract.fetch()` directly and retain
the same egress behavior.
