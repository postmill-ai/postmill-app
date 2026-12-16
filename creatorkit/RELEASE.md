# CreatorKit release preparation

CreatorKit is a working name. Obtain brand clearance, operator approval of the policies and a legal review of AGPL obligations before launch. Keep upstream copyright, licence and attribution notices. Document the date and nature of changes in the release history. Keep third-party asset licences with the corresponding files.

## Configure one operator

Set the public brand values in .env.example in your build environment and in the runtime environment. Keep all credentials out of these values. Next.js embeds public fields at build time. Rebuild after changes. Keep FRONTEND_URL and NEXT_PUBLIC_BACKEND_URL aligned with the public origins and deployed API path. SDK users must supply the actual API base as the second constructor argument. The default intentionally resolves to a reserved domain.

Serve terms, privacy, /retention, /deletion, /refunds, /extension and the linked documentation at the configured destinations. Publish approved policy text and support details. Set NEXT_PUBLIC_BRAND_EXTENSION to the operator's listing when ready. Replace the reserved origin in apps/extension/manifest.json with the exact approved HTTPS origin, register a new extension ID, set EXTENSION_ID and verify messaging with a clean browser profile. Leave analytics identifiers unset unless approved.

External publishing is optional. To enable it, set NEXT_PUBLIC_BRAND_MARKETPLACE and TEMPLATE_STORE_URL to the same approved HTTPS origin and register its exact /auth/callback/postmill URL in FEDERATION_TRUSTED_REDIRECT_URIS. Review pairing, seller terms and payout arrangements first. Local design files do not require a store.

## Publish corresponding source

1. Use a clean, reviewed commit. Record its SHA, dependency lockfile, build tools and changes since upstream. Check the tracked file list for credentials, private data and third-party distribution restrictions.
2. Provide the exact modified source, licences, build scripts, migrations and sample configuration, including any additional files needed to reproduce the build. A starting point is `git archive --format=tar.gz -o ../source.tar.gz HEAD`. Inspect the result and rehearse a clean build from it.
3. Host the archive at a free, public, version-specific HTTPS destination. Set NEXT_PUBLIC_BRAND_SOURCE to this destination. Keep it available while the release is served. Confirm anonymous download and compare the archive with the deployed revision.
4. Run `node tools/check-brand.mjs` with exported public settings. This validates configuration syntax and reserved domains only. Verify every link in a signed-out browser, including sign-in, public shares and About. Check outgoing email with a local sink.
5. For versioned Docker builds pass NEXT_PUBLIC_VERSION and each configured NEXT_PUBLIC_BRAND_* as named build arguments. The versioned build rejects placeholder configuration. Use an operator-controlled registry. The inherited upstream publishing workflows have not been provisioned for this fork and must remain unused until registry, signing, public build arguments and destinations are reviewed.
