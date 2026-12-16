# Docker Deployment

The `docker-compose.yaml` at the repository root defines the full production stack. PostgreSQL and
Sentry Spotlight run in containers; Redis is expected as an external endpoint (for example, Upstash).
This file is the canonical deployment reference and is used as-is or adapted to Coolify, Portainer,
Kubernetes, or a raw `docker compose up`.

## Quick start

```bash
# Clone the repository
git clone https://github.com/postmill-ai/postmill-app.git
cd postmill-app

# Copy and edit environment
cp .env.example .env
# Edit .env with your values (see Configuration)

# Start everything
docker compose up -d
```

The application will be available at `http://localhost:4007`.

## Container images

Postmill publishes the all-in-one image to GitHub Container Registry on every release, and also
copies it to Docker Hub as a convenience mirror. Both are official; pull from whichever suits your
environment.

| Registry | Image | Notes |
|---|---|---|
| GitHub Container Registry | `ghcr.io/postmill-ai/postmill-app` | Published automatically by the release workflow. Used by the shipped `docker-compose.yaml`. No anonymous pull rate limit |
| Docker Hub | `postmillai/postmill-app` | The same image, copied over manually at release time — it may lag GHCR briefly. Anonymous pulls are subject to Docker Hub's rate limits |

```bash
docker pull ghcr.io/postmill-ai/postmill-app:v1.7.0   # GitHub Container Registry
docker pull postmillai/postmill-app:v1.7.0            # Docker Hub
```

Each release is available on both as `:vX.Y.Z` and `:latest`, built for `linux/amd64` only.

::: tip Pinning by digest
The two registries serve identical layers, but the top-level manifest digest differs between them
(the Docker Hub copy is wrapped in a single-platform image index). Pin by version tag, or take the
digest from the registry you actually pull from.
:::

## Service inventory

### Application stack (`postmill-network`)

| Service              | Image                                   | Port            | Purpose |
|----------------------|-----------------------------------------|-----------------|---------|
| `postmill`           | `ghcr.io/postmill-ai/postmill-app:latest` (or `postmillai/postmill-app:latest` — see [Container images](#container-images))  | `4007:5000`     | All-in-one app: nginx on :5000 routes `/api/*` and `/.well-known/postmill-identity` → NestJS backend (:3000), serves `/uploads/*` from the uploads volume (missing files fall through to the frontend), and sends everything else → Next.js frontend (:4200); backend and frontend are internal-only |
| `postmill-postgres`  | `postgres:17-alpine`                    | —               | Application database |
| `spotlight`          | `ghcr.io/getsentry/spotlight:latest`    | `8969:8969`     | Sentry debug proxy (dev/monitoring) |

**Postmill container environment** (the minimum required):

```yaml
MAIN_URL: 'http://localhost:4007'
FRONTEND_URL: 'http://localhost:4007'
NEXT_PUBLIC_BACKEND_URL: 'http://localhost:4007/api'
JWT_SECRET: 'your-random-secret-here'
DATABASE_URL: 'postgresql://postmill-user:postmill-password@postmill-postgres:5432/postmill-db-local'
# Redis is an external endpoint (for example, Upstash). Provide a redis:// or rediss:// URL.
REDIS_URL: '${REDIS_URL}'
BACKEND_INTERNAL_URL: 'http://localhost:3000'
IS_GENERAL: 'true'
DISABLE_REGISTRATION: 'false'
UPLOAD_DIRECTORY: '/uploads'
MEDIA_UPLOAD_MAX_BYTES: '1073741824'
API_LIMIT: 600
```

### Networks

| Network            | Type   | Services |
|--------------------|--------|----------|
| `postmill-network` | bridge | postmill, postmill-postgres, spotlight |

### Volumes

| Volume               | Mount point               | Purpose |
|----------------------|---------------------------|---------|
| `postgres-volume`    | `/var/lib/postgresql/data` | Application Postgres data |
| `postmill-config`    | `/config/`                | Application runtime config |
| `postmill-uploads`   | `/uploads/`               | Uploaded media in local platform mode (the default). With `STORAGE_PROVIDER=s3`, it remains the migration source and rollback target, and nginx still serves legacy `/uploads/...` URLs from it, passing files no longer on disk to the frontend's S3 redirect |

The `:latest` tag shown above is suitable for quick-start only. In production, pin a specific
version tag (for example, `ghcr.io/postmill-ai/postmill-app:v1.7.0`, or `postmillai/postmill-app:v1.7.0`
on Docker Hub) to get a known rollback target.

### Organization archive spool

Organization exports and setup imports are spooled under `ORG_PORTABILITY_SPOOL_DIR`. When it is
unset, the spool is `${TMPDIR}/postmill-org-archives`, which is `/tmp/postmill-org-archives` in the
image. `docker-compose.yaml` declares no volume for it, so the spool lives in the container's
writable layer. A plain `docker restart` keeps it. Recreating the container discards it, and that
happens on an image upgrade, a `docker compose up` after a config change, or `docker compose down`.
Any export waiting for download, or import being validated, is then lost. Completed exports expire
24 hours after they finish anyway, so this is usually acceptable: the owner requests a new export or uploads the
archive again.

To keep in-flight archives across container recreation, mount a private volume and point the spool
at it. Keep it outside `/uploads` and never inside a public bucket:

```yaml
services:
  postmill:
    environment:
      ORG_PORTABILITY_SPOOL_DIR: '/var/lib/postmill/org-archives'
    volumes:
      - postmill-org-archives:/var/lib/postmill/org-archives

volumes:
  postmill-org-archives:
    external: false
```

The container runs as the unprivileged `app` user, and a new named volume mounted at a path the
image does not contain starts out owned by root. Give it to `app` once and keep it private:

```bash
APP_UID=$(docker exec postmill id -u)
docker run --rm -v postmill-app_postmill-org-archives:/d alpine sh -c "chown $APP_UID /d && chmod 700 /d"
```

Size the volume for the largest archive you allow (`ORG_PORTABILITY_MAX_ARCHIVE_BYTES`, default
about 4 GiB). An import also needs room for one extraction and its staged assets. Do not include
this volume in backups; see [Backup & Retention](./backup-and-retention.md#what-not-to-back-up).

### Stop grace period

On `SIGTERM` the backend drains HTTP for up to 5 seconds before closing Redis and Prisma (see
[Scaling → Graceful shutdown](./scaling.md#graceful-shutdown)). The shipped compose file sets no
`stop_grace_period`, so Docker's 10-second default applies. Add headroom in production:

```yaml
services:
  postmill:
    stop_grace_period: 30s
```

## Background jobs

Background jobs are handled by Inngest. Set the required environment variables on the `postmill`
service:

```yaml
environment:
  USE_INNGEST: 'true'
  INNGEST_EVENT_KEY: '...'
  INNGEST_SIGNING_KEY: '...'
  INNGEST_SERVE_ORIGIN: 'https://postmill.example.com'
```

For local development, use the Inngest dev server instead:

```yaml
environment:
  INNGEST_DEV: '1'
  INNGEST_BASE_URL: 'http://localhost:8288'
```

The main scheduled functions are:

- **Analytics collection** — daily sweep per org (channel snapshots, post snapshots, rollup/prune, watchlist probes)
- **Comments collection** — per-org comment sync (fetch, reply, prune, notify)
- **Missing post scanner** — hourly scan for stuck posts
- **Organization archive expiry** — hourly purge of expired export/import archives (completed exports 24 hours after they finish; stalled jobs after 24 hours idle)

See [Inngest & Cron](./inngest-and-cron.md) for details.

## Production hardening

### TLS reverse proxy

The `postmill` service listens on port 5000 (HTTP). In production, place it behind a reverse proxy
with TLS termination (nginx, Caddy, Traefik, or your cloud load balancer).

```nginx
# Example nginx
# Add this map to the http {} block of your nginx.conf.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name postmill.example.com;

    location / {
        proxy_pass http://127.0.0.1:4007;
        proxy_http_version 1.1;
        # Media uploads and .pdesign/setup imports pass through this proxy.
        client_max_body_size 2G;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        # Forward WebSocket upgrades for designer collaboration.
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        # Idle collaboration sockets outlive nginx's 60-second default.
        proxy_read_timeout 3600s;
    }
}
```

**WebSocket requirements.** Designer collaboration uses a WebSocket at `/api/collaboration`. Other
real-time features, such as the AI Designer, also use WebSockets. Your reverse proxy must speak
HTTP/1.1 and forward the `Upgrade` and `Connection` headers as shown above, and it must not close
idle connections before the user's next edit. Collaboration has no polling fallback, so a proxy
that strips the upgrade headers (or uses a short read timeout) leaves it unable to connect. Caddy
and Traefik forward WebSocket upgrades by default; for nginx, use the configuration above.

### Secrets management

Never commit `.env` to version control. Use Docker secrets, a `.env` file with restricted
permissions, or your orchestration platform's secret store.

### Backups

At minimum, back up the `postgres-volume` volume and the `postmill-uploads` volume. With
`STORAGE_PROVIDER=s3`, also back up the platform bucket. See
[Backup & Retention](./backup-and-retention.md).

### Resource limits

Add resource constraints to the compose file for production:

```yaml
services:
  postmill:
    deploy:
      resources:
        limits:
          memory: 2G
```

### Migrations on boot

The container applies committed migrations **before it starts the backend, frontend or nginx** (it
does not run `prisma-generate`; the Prisma client is generated at image build time from the schema
baked into the image). `docker/entrypoint.sh` calls `tools/db/migrate-deploy-safe.mjs`, which runs the
canonical `prisma migrate deploy` and exits non-zero on failure so the container never serves traffic
against an older schema. `pnpm` is not installed in the runtime image, but the pinned Prisma CLI
(6.5.0) is, so no download is needed.

Check the migration status after a deploy:

```bash
# Run inside the container once the image is up
docker exec -w /app postmill node_modules/.bin/prisma migrate status \
  --schema ./libraries/nestjs-libraries/src/database/prisma/schema.prisma

# Or, from a source checkout, the helper that applies pending migrations for you
./tools/db/postmill-migrate.sh
```

The helper and `docker exec` only work on a running container. If it is crash-looping after a failed
migration, use the one-off `docker compose run` form in
[Upgrading → Verify migrations](./upgrading.md#_5-verify-migrations).

For local prototyping or reset only, `pnpm run prisma-db-push` is available; never use it against a
shared or production database.

> Verified against v1.7.0
