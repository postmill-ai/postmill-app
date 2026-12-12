# @postmill-ai/provider-youtube

YouTube social provider (`social/youtube@v1`) and analytics.

## SSRF / VPN egress posture

The official `googleapis` OAuth2 client is configured with a Gaxios
`fetchImplementation` that delegates to the channel-aware raw transport. OAuth
token exchange and refresh, token-info and identity calls, YouTube Data API calls,
and YouTube Analytics API calls all use that transport.

The raw transport applies the SSRF-safe dispatcher, request timeout, and active
per-channel VPN dispatcher while returning non-2xx responses to Gaxios for its
normal API error handling. Downloading user-supplied video and thumbnail media
continues to use `safeFetch` for public-URL validation and redirect checks.
