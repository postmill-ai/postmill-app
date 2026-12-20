# Contributing

Contributions are welcome - code, docs, whatever it might be! If this is your first contribution to an Open Source project or you're a core maintainer of multiple projects, your time and interest in contributing to this project is most welcome.

## Read the developers guide

The main documentation site has a [developer guide](https://docs.postmill.ai/developer-docs/). That guide provides you a good understanding of the project structure, and how to setup your development environment. Read this document after you have read that guide. This document is intended to provide you a good understanding of how to submit your first contribution.

## Discuss your contribution first

Before submitting a large contribution, please open a [GitHub Discussion](https://github.com/postmill-ai/postmill-app/discussions) or an issue. This helps us evaluate whether your contribution is a good fit for the project — and saves you time if it isn't. We will review your idea and get back to you as soon as possible.

## Sign the Contributor License Agreement (CLA)

Before we can merge your contribution, you must agree to our Contributor License Agreement (CLA). This documents the rights you grant us and helps ensure that Postmill can always remain Free and Open Source Software.

- Contributing as an individual? The [Individual Contributor License Agreement (ICLA)](./ICLA.md) applies.
- Contributing on behalf of a company or other legal entity? The [Entity Contributor License Agreement (CCLA)](./CCLA.md) applies.

You accept the agreement by sending your written acceptance by email to [legal@postmill.ai](mailto:legal@postmill.ai), referencing the applicable agreement (ICLA or CCLA) as described in those files. You only need to do this once, and it covers your present and future contributions to Postmill.

## Write code with others

This is an open source project, with an open and welcoming community that is always keen to welcome new contributors. We recommend the two best ways to interact with the community are:

- **GitHub issues**: To discuss more slowly, or longer-written messages.
- **[GitHub Discussions](https://github.com/postmill-ai/postmill-app/discussions)**: To ask questions and get quicker feedback.

As a general rule;

- **If a change is less than 3 lines**: You're probably safe just to submit the change without a discussion. This includes typos, dependency changes, and quick fixes, etc.
- **If a change is more than 3 lines**: It's probably best to discuss the change in an issue or on discord first. This is simply because you might not be aware of the roadmap for the project, or understand the impact this change might have. We're just trying to save you time here, and importantly, avoid you being disappointed if your change isn't accepted.

## Types of Contributions

Contributions can include:

- **Code improvements:** Fixing bugs or adding new features.
- **Documentation updates:** Enhancing clarity or adding missing information.
- **Feature requests:** Suggesting new capabilities or integrations.
- **Bug reports:** Identifying and reporting issues.

## AI

To ensure the quality and maintainability of the codebase, **we do not accept Pull Requests generated primarily by AI tools** (e.g., ChatGPT, GitHub Copilot, Claude Code, etc.). 
All contributions must be the original work of the author. We reserve the right to close any PR that appears to be AI-generated without further review.

## How to contribute

This project follows a Fork/Feature Branch/Pull Request model. If you're not familiar with this, here's how it works:

1. **Fork the project:** Create a personal copy of the repository on your GitHub account.
2. **Clone your fork:** Bring a copy of your fork to your local machine.
   ```bash
   git clone https://github.com/YOUR_USERNAME/postmill-app.git
   ```
3. **Create a new branch**: Start a new branch for your changes
   ```bash
   git checkout -b feature/your-feature-name
   ```
4. **Make your changes**: Implement the changes you wish to contribute.
5. **Push your changes**: Upload your changes to your fork.
   ```bash
   git push -u origin feature/your-feature-name
   ```
6. **Create a pull request**: Propose your changes **to the main branch**.

# Releasing

Releases are tag-driven; nothing is published from a laptop. Never `git push --tags` — push tags by
name so stale local tags can't fire a workflow.

**App release** (container image + GitHub Release):

1. Add a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` and set `version.txt` to `vX.Y.Z`; merge.
2. `git tag vX.Y.Z && git push origin vX.Y.Z`. `build-containers.yml` refuses a tag that doesn't
   match `version.txt`, builds and smoke-tests the image locally, then pushes
   `ghcr.io/postmill-ai/postmill-app:vX.Y.Z` and `:latest` only after those checks pass, and creates
   the release with the digest and a `docker save` tarball attached. A failed build or smoke test
   leaves the previously published tags untouched.
3. Verify: `gh release view vX.Y.Z` and `docker pull ghcr.io/postmill-ai/postmill-app:vX.Y.Z`.

**Production deploy verification** (the maintained Postmill host):

Run these checks on the host as the user that runs the backend (the `systemd --user` unit's user),
from the deployed checkout. They are the checks that unit tests cannot cover: the render image is
present for the deploying user, the backend unit is running the freshly restarted release and
reports a Sentry release, and the import-chunk validator works on the production Node runtime.

1. **Build the render image before restarting the backend.**

   ```bash
   node tools/release/verify-deploy.mjs --build-render-image --skip-sentry
   ```

   This builds `docker/Containerfile.render` even when `localhost/postmill-render:latest` already
   exists, so a stale image cannot survive a release, then verifies the image is visible to the
   backend user. Run this exact form while the backend is stopped (for example after stopping it
   for `migrate deploy`): with `--skip-sentry`, if the `systemd --user` unit is not active, the
   script reads the render configuration from the repo `.env` (`--env-file .env` also works). When
   the unit is running, it resolves the configured `VIDEO_RENDER_IMAGE` from the running process,
   so the previous backend process may still be running. Do this before the restart in the next
   step: until the image is rebuilt, the new backend renders with the previous release's image,
   and those renders can fail.

2. **Tag backend Sentry events with the deployed revision.** In the backend unit's environment set
   `SENTRY_RELEASE` to `$(git rev-parse HEAD)` (or the release tag, for example `v2.0.0`). The value
   must change on every deploy; dotenv does not perform command substitution, so write the literal
   SHA/tag. Then reload and restart:

   ```bash
   systemctl --user daemon-reload
   systemctl --user restart postmill-backend
   ```

3. **Verify the running backend's release.** This checks that the backend unit is active (running)
   and that its process started after the repo `.env` and backend `dist` were last written, then
   checks the running backend's `SENTRY_RELEASE` against the deployed revision; the render image
   and import checks already ran in step 1. A skipped or failed restart fails even if `.env` already
   has the new value. It is read-only:

   ```bash
   node tools/release/verify-deploy.mjs \
     --skip-render \
     --skip-import \
     --expect-sha "$(git rev-parse HEAD)"
   ```

   If you tagged the release and set `SENTRY_RELEASE` to the tag, pass `--expect-sha <tag>` instead
   of the SHA. Tags must match exactly; a SHA may match by abbreviation only when the shorter value
   has at least 7 hex characters. The last output line starts with `Deploy prerequisites verified.`
   Each failed check prints the command or setting it needs.

4. **Finish with the two end-to-end checks.** Trigger one Designer video export and confirm the job
   completes without a render-image error. Then use a throwaway account to run **Setup → Import**
   with an export archive over 3 MiB. Import only works for an organization that has not completed
   setup and holds no data; imported channels arrive disabled, so nothing publishes. Confirm the
   import finishes, delete the throwaway organization, and record the Node version, chunk size, and
   result in the release ticket.

> The script does not start a render, send a Sentry event, or touch the database. It checks the
> `systemd --user` unit state and reads the repo `.env`, `/proc/<pid>/environ`, `/proc/<pid>/stat`,
> and `/proc/uptime` for the backend unit; pass `--backend-pid` or `--env-file` when the backend
> does not run under a `systemd --user` unit (`--env-file` skips the process freshness check).
> Process freshness is part of the Sentry release verification, so `--skip-sentry` also skips it.
> With `--skip-sentry`, a stopped or inactive unit falls back to the repo `.env` for render
> configuration.

**SDK release** (`@postmill-ai/postmill-sdk`, versioned independently):

1. Bump `version` in `apps/sdk/package.json` and the version line in `docs/developer-docs/sdk.md`; merge.
2. Optional rehearsal: Actions → *Publish SDK* → *Run workflow* with `dry_run` on. A non-dry-run
   manual run is only accepted once `sdk-vX.Y.Z` exists on origin and points at the run's HEAD; start
   it from the tag (or its commit) so the published code matches the tag.
3. `git tag sdk-vX.Y.Z && git push origin sdk-vX.Y.Z`. `publish-sdk.yml` requires the remote tag to
   match `package.json` and the checked-out commit, publishes to npm with provenance and to GitHub
   Packages, and creates the release.

**One-time setup** (must be in place before the first run of each workflow):

- npm auth is OIDC trusted publishing, so there is no `NPM_TOKEN` secret: on npmjs.com the package's
  *Trusted Publisher* names this repository and the workflow file `publish-sdk.yml`.
- A GHCR package first pushed by Actions is private; make it public once under the package's
  settings so self-hosters can pull anonymously.

# Need Help?

Again, do check the [developer guide](https://docs.postmill.ai/developer-docs/). Much of what you probably need to know is in there.

If you encounter any issues, please check the [documentation](https://docs.postmill.ai) or open a GitHub Discussion. Your contributions help make Postmill better!
