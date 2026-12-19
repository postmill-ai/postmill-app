#!/usr/bin/env bash
# All-in-one image entrypoint: substitutes the runtime NEXT_PUBLIC_BACKEND_URL
# into the prebuilt frontend, then runs nginx (:5000) in front of the NestJS
# backend (:3000) and the Next.js frontend prod server (:4200).
#
# No PM2, no supervisor: three background children + `wait -n`. If any child
# dies the entrypoint exits non-zero and the container restart policy takes
# over; SIGTERM/SIGINT are forwarded to all children.

set -u

export NEXT_PUBLIC_BACKEND_URL="${NEXT_PUBLIC_BACKEND_URL:-http://localhost:4007/api}"

# --- Runtime substitution of the build-time backend-URL placeholder ---------
# The frontend build bakes NEXT_PUBLIC_BACKEND_URL into client chunks and the
# CSP connect-src baked into .next/routes-manifest.json (see the CSP guard in
# apps/frontend/next.config.ts). The image is install-agnostic, so it ships a
# placeholder absolute URL and we rewrite it here, on every boot, before any
# process serves traffic. A container RESTART keeps the already-substituted
# files (only a recreate re-runs on the pristine image), so we record the last
# substituted values in a state file under .next and rewrite FROM those — a
# restart with a changed NEXT_PUBLIC_BACKEND_URL now re-substitutes correctly.
NEXT_DIR=/app/apps/frontend/.next
STATE_FILE="$NEXT_DIR/.backend-url-state"
PLACEHOLDER_URL='https://backend-url-not-set.postmill.invalid/api'
PLACEHOLDER_ORIGIN='https://backend-url-not-set.postmill.invalid'

# Escape sed search and replacement specials in runtime values.
esc_search() { printf '%s' "$1" | sed -e 's/[][\.*^$|]/\\&/g'; }
esc_replacement() { printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'; }

# connect-src holds the bare ORIGIN (no /api path) — compute it the same way
# apps/frontend/next.config.ts does. Only HTTP(S) URLs have a usable origin.
if ! BACKEND_ORIGIN="$(node -e '
  try {
    const url = new URL(process.env.NEXT_PUBLIC_BACKEND_URL);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") process.exit(1);
    console.log(url.origin);
  } catch { process.exit(1); }
')"; then
  printf '%s\n' 'ERROR: NEXT_PUBLIC_BACKEND_URL must be a valid absolute HTTP(S) URL (for example, http://localhost:4007/api).' >&2
  exit 1
fi

# What is currently baked into .next: the placeholder on first boot, else the
# values from the previous run's state file.
PREV_URL="$PLACEHOLDER_URL"
PREV_ORIGIN="$PLACEHOLDER_ORIGIN"
if [ -f "$STATE_FILE" ]; then
  PREV_URL="$(sed -n '1p' "$STATE_FILE")"
  PREV_ORIGIN="$(sed -n '2p' "$STATE_FILE")"
  case "$PREV_ORIGIN" in
    http://*|https://*) ;;
    *)
      printf '%s\n' 'ERROR: Invalid previous backend URL state; recreate the all-in-one container before restarting.' >&2
      exit 1
      ;;
  esac
  if [ -z "$PREV_URL" ]; then
    printf '%s\n' 'ERROR: Invalid previous backend URL state; recreate the all-in-one container before restarting.' >&2
    exit 1
  fi
fi

if [ "$PREV_URL" != "$NEXT_PUBLIC_BACKEND_URL" ] && [ -n "$PREV_ORIGIN" ] && grep -rlqF -- "$PREV_ORIGIN" "$NEXT_DIR" 2>/dev/null; then
  url_esc="$(esc_replacement "$NEXT_PUBLIC_BACKEND_URL")"
  origin_esc="$(esc_replacement "$BACKEND_ORIGIN")"
  # The chunks hold only the full URL, so they take the URL rewrite. The
  # manifest is the only place that holds the bare origin, for the baked CSP:
  # a pathless previous URL equals that origin, so replacing the full URL
  # there would leak the new API path into connect-src. Give the manifest the
  # origin only, and do not sweep the chunks again — the new URL can start
  # with the previous origin, which would append the new suffix twice.
  grep -rlF --exclude=routes-manifest.json -- "$PREV_URL" "$NEXT_DIR" 2>/dev/null | while IFS= read -r file; do
    sed "s|$(esc_search "$PREV_URL")|$url_esc|g" "$file" > "$file.tmp" && mv "$file.tmp" "$file"
  done
  if [ -n "$BACKEND_ORIGIN" ]; then
    grep -rlF --include=routes-manifest.json -- "$PREV_ORIGIN" "$NEXT_DIR" 2>/dev/null | while IFS= read -r file; do
      sed "s|$(esc_search "$PREV_ORIGIN")|$origin_esc|g" "$file" > "$file.tmp" && mv "$file.tmp" "$file"
    done
  fi
fi

# Record what is baked in now, for the next boot (also on the no-op path, so a
# crash between sed and state-write can't wedge the container — worst case the
# next boot re-runs the same substitution, which then no-ops).
printf '%s\n%s\n' "$NEXT_PUBLIC_BACKEND_URL" "$BACKEND_ORIGIN" > "$STATE_FILE"

# --- Apply committed migrations before ANY process serves traffic -----------
# The Prisma client is generated at image build time from the schema baked into
# this image. Starting the backend against an older database schema makes every
# query that selects a newly added column fail (e.g. Post.pausedAt in v1.7.0),
# so apply the committed migrations first — the same `migrate deploy` path CI and
# production use. Prisma takes a Postgres advisory lock, so concurrent replicas
# apply one at a time; a replica that times out waiting exits and is restarted by
# its policy. `--no-baseline` is deliberate: a database with tables but no
# migration history at boot is not the supported legacy db-push case (the upgrade
# path always recorded history), so refuse rather than record a false baseline.
# If a migration fails, exit non-zero and let the restart policy retry instead of
# serving a schema-incompatible app.
echo "[entrypoint] applying database migrations..."
if ! node /app/tools/db/migrate-deploy-safe.mjs --no-baseline; then
  echo "[entrypoint] database migrations failed; refusing to serve traffic." >&2
  exit 1
fi

mkdir -p /tmp/nginx

pids=()

node --experimental-require-module /app/apps/backend/dist/apps/backend/src/main.js &
pids+=($!)

# `pnpm prune --prod` empties the per-workspace node_modules; all production
# deps (incl. `next`) resolve from the root /app/node_modules instead.
(cd /app/apps/frontend && /app/node_modules/.bin/next start -H 127.0.0.1 -p 4200) &
pids+=($!)

nginx -c /app/docker/nginx.prod.conf &
pids+=($!)

shutdown() {
  kill "${pids[@]}" 2>/dev/null
  wait "${pids[@]}" 2>/dev/null
  exit 0
}
trap shutdown TERM INT

# Wait for the FIRST child to exit; then bring the rest down and propagate the
# status so `restart: always` can recreate a fully-healthy stack.
wait -n "${pids[@]}"
status=$?
kill "${pids[@]}" 2>/dev/null
wait "${pids[@]}" 2>/dev/null
exit "$status"
