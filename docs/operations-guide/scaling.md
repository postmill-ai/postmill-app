# Scaling & Deployment

This page covers running Postmill in production: the published all-in-one image,
horizontal scaling, health probes, graceful shutdown, fail-fast configuration, the
collaboration and AI Designer single-instance constraints, and OpenTelemetry tracing.

## Production image (all-in-one)

Use the multi-stage [`Dockerfile`](https://github.com/postmill-ai/postmill-app/blob/main/Dockerfile)
at the repo root for production — **not** `docker/Dockerfile.dev`. The differences matter:

| | `docker/Dockerfile.dev` | `Dockerfile` (production) |
|---|---|---|
| Dependencies | all (including devDependencies) | production only (`pnpm prune --prod`) |
| Process model | `nginx` + PM2 (multiple processes) | `nginx` + backend + frontend via a plain bash entrypoint (no PM2) |
| User | root | unprivileged `app` user |
| Build | in-image, every boot | separate builder stage, artifacts only |
| Healthcheck | none | `HEALTHCHECK` → `/health/live` through nginx |

```bash
docker build -f Dockerfile -t postmill-app .
docker run -p 4007:5000 --env-file .env postmill-app
```

Building is only necessary if you are modifying Postmill. For a stock deployment, pull the published
image from GHCR or Docker Hub instead — see
[Container images](./docker.md#container-images).

**All-in-one process model.** The image runs three processes under
[`docker/entrypoint.sh`](https://github.com/postmill-ai/postmill-app/blob/main/docker/entrypoint.sh):
nginx on container port **5000** (the only published port), the NestJS backend on 127.0.0.1:**3000**,
and the Next.js frontend prod server on 127.0.0.1:**4200**. nginx routes `/api/*` to the backend
(stripping the `/api` prefix — the backend serves routes at root), serves `/uploads/*` from the
uploads volume, and proxies everything else to the frontend. There is no PM2: the entrypoint is a
plain bash script that applies the committed Prisma migrations first (and exits if they fail), starts
the three children only once the schema is current, traps signals, and exits if any child dies, so the
container restart policy restores a healthy stack.

**Install-agnostic frontend URL.** The frontend build bakes `NEXT_PUBLIC_BACKEND_URL` into the
client bundles and the CSP `connect-src`, so the image is built with a placeholder URL
(`https://backend-url-not-set.postmill.invalid/api`) which the entrypoint substitutes with the real
runtime `NEXT_PUBLIC_BACKEND_URL` across `.next/` on every container start.

**Scaling out** means running N replicas of this container behind a load balancer (Kubernetes
`replicas`, ECS desired count, Nomad `count`, etc.). The collaboration caveat below applies to the
backend inside each replica.

### Render worker image

The Podman video-render worker (`docker/Containerfile.render`) also runs as an unprivileged user
(`render`), not root. See [Video Rendering](./video-rendering.md).

## Horizontal scaling

The backend is largely stateless and safe to run as multiple replicas, with these
caveats:

- **Database & Redis** are shared across replicas (Postgres, Redis). Tune the Prisma pool
  with `DATABASE_CONNECTION_LIMIT` / `DATABASE_POOL_TIMEOUT` so N replicas plus the Inngest
  worker don't exhaust Postgres connections.
- **Background jobs** run on Inngest, which handles its own concurrency/idempotency — they
  are not duplicated per replica.
- **Boot-time RBAC seeding** is replica-safe: the system-role seeder serializes on a
  PostgreSQL transaction-scoped advisory lock, and a partial unique index enforces one
  system role per key. Concurrent replicas can start against a fresh database without
  creating duplicate roles.
- **Collaboration and AI Designer websockets** are **not** multi-replica-safe by default — see below.

## Collaboration and AI Designer single-instance constraint

The real-time collaboration websocket keeps a live Yjs document per room **in process memory**
with no shared backing store. If two replicas serve clients editing the same document, their
in-memory copies diverge and edits are silently lost. It is a plain `ws` endpoint on the
backend's HTTP server at the `/collaboration` path — not a Socket.IO namespace.

The AI Designer is a Socket.IO gateway. `/ai-designer` is only the **namespace** carried in the
handshake; the HTTP and WebSocket traffic goes to the Engine.IO path `<backend path>/socket.io/`
(e.g. `/api/socket.io/` in the all-in-one image, whose nginx maps `/api/` to the backend, or
`/socket.io/` when the backend is served at the origin root). A sticky-session rule written for
`/ai-designer` never matches. The namespace likewise uses the in-memory adapter, and the
conductor keeps pipeline mutexes, prompt correlation and circuit breakers in process.

Until shared adapters/stores ship, pick one of:

1. **Pin the stateful websockets to a single replica** with sticky sessions. The public paths to
   match at the edge are:
   - `<backend path>/collaboration` — the plain collaboration WebSocket (e.g. `/api/collaboration`
     in the all-in-one image, or `/collaboration` when the backend is at the origin root).
   - `<backend path>/socket.io/` — the AI Designer's Engine.IO handshake and upgrade (e.g.
     `/api/socket.io/`; `/socket.io/` when the backend is at the origin root).
2. Run a single backend replica for deployments that don't need horizontal scale.

### `COLLAB_SINGLE_INSTANCE`

| Variable | Default | Meaning |
|---|---|---|
| `COLLAB_SINGLE_INSTANCE` | `true` | Asserts the collaboration websocket is pinned to one replica. The default is safe. |
| `COLLAB_REDIS_ADAPTER` | _(unset)_ | Reserved for the future Yjs-over-Redis adapter. Not yet implemented. |

If you set `COLLAB_SINGLE_INSTANCE=false` **without** `COLLAB_REDIS_ADAPTER`, the backend
logs a loud warning at boot — you are asserting multi-replica collaboration with no shared
state, which loses edits.

> **Tracked follow-up:** full Yjs-over-Redis (or `y-websocket` Redis adapter) sync so the
> collaboration websocket can run on multiple replicas without sticky sessions. Not
> implemented in this release; `COLLAB_REDIS_ADAPTER` is the reserved switch for it.

## Health probes (liveness vs readiness)

Three endpoints, all unauthenticated and throttle-exempt:

| Endpoint | Cost | Returns | Use for |
|---|---|---|---|
| `GET /health/live` | cheap, no dependencies | always `200` while the process serves | container `HEALTHCHECK`, orchestrator **liveness** probe |
| `GET /health/ready` | checks DB + Redis | `200` when both are reachable, `503` otherwise with per-dependency status | orchestrator **readiness** probe (gate traffic) |
| `GET /health` | checks Inngest wiring, required handlers + last cron runs | `200` summary; a required handler missing from the build is listed in `inngest.missingRequiredFunctions` and sets `inngest.healthy` to `false` | operator dashboard / debugging |

`/health/ready` returns a per-dependency body so you can see which hard dependency is down:

```json
{
  "status": "unavailable",
  "timestamp": "...",
  "dependencies": {
    "database": { "ok": false, "error": "..." },
    "redis": { "ok": true }
  }
}
```

Wire liveness to `/health/live` and readiness to `/health/ready`. Don't use `/health/ready`
for liveness — a transient DB blip would restart an otherwise healthy process.

The entrypoint applies pending migrations before the backend starts, so `/health/live` doesn't
answer during an upgrade's migrations. Give the liveness probe a startup allowance longer than the
release's migrations (a Kubernetes `startupProbe`). With several replicas, roll out one replica first
and scale up once it is healthy. Prisma lets only one replica apply migrations; the others exit when
their advisory-lock wait times out and are restarted.

Rolling upgrades are supported across v1.7.x and v2.0.0 without draining old writers first. The
v2.0.0 notification recipient delivery is staged: new replicas write per-recipient rows to the
additive `NotificationDelivery` table and never write unread rows to the legacy `NotificationRead`
marker table, so v1.7.x replicas still count new notifications as unread and keep rendering them.
New readers keep base-written notifications (including rows written during the transition)
visible and unread through legacy-compatible predicates; per-recipient deletes on legacy rows
stage a delivery tombstone rather than a legacy read marker. A repeatable boot reconciliation
materializes delivery rows for legacy notifications (`recipientScoped = false`) and flips their `recipientScoped` flag; it
runs on every backend start, so after old replicas are drained a restart of a v2.0.0 replica (or
the next deploy) reconciles the transition rows before any can remain permanently legacy-shaped.
See `agents/notifications.md` § Recipient-scoped in-app state for the full compatibility matrix.
Digest delivery is staged the same way: a v2.0.0 claim moves the batch from
`NotificationDigestQueue` into `NotificationDigestDelivery`, so v1.7.x digest workers cannot see or
delete a claimed batch; stop old digest workers and drain their pending sends before the v2.0.0
digest workers run to avoid a select-before-move duplicate.
Lifetime-code receipts are preserved across the boundary too: a v2.0.0 organization teardown
detaches legacy-visible `UsedCodes` rows (`orgId` becomes `NULL`) and a trigger turns direct or
cascaded deletes of attached receipts into the same detach, while an insert trigger mirrors every
receipt into `RedeemedLifetimeCode`, so v1.7.x replicas still see redeemed codes as used until
they are drained and cleanup cannot free a code.

## Graceful shutdown

On `SIGTERM`/`SIGINT` the backend stops accepting HTTP work, closes idle keep-alive and
websocket connections, then allows up to **5 seconds** for active HTTP requests to drain. Any
remaining HTTP connections are force-closed before NestJS shutdown hooks (`app.close()`)
disconnect Prisma and quit Redis; the process then exits once. Give the container a termination
grace period comfortably above that drain deadline (for example, Docker `stop_grace_period: 30s`
or Kubernetes `terminationGracePeriodSeconds: 30`).

## Fail-fast configuration validation

In production the backend refuses to start on a fatal misconfiguration instead of serving
broken traffic. Fatal (boot-blocking) issues:

- `JWT_SECRET` missing (shorter than 32 characters is only a warning — lengthening it rotates
  the derived encryption key)
- `DATABASE_URL` missing
- neither `FRONTEND_URL` nor `MAIN_URL` set
- Inngest keys (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`) missing when `USE_INNGEST=true` and
  `INNGEST_DEV` is not `1`
- an invalid `STORAGE_PROVIDER` (anything but `local` or `s3`), or `STORAGE_PROVIDER=s3` with any of
  `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION` or `S3_PUBLIC_URL` missing,
  or with a non-HTTP(S) `S3_PUBLIC_URL`/`S3_ENDPOINT`

The exit fires when `NODE_ENV=production` (`NOT_SECURED` does not bypass it), or anywhere
`CONFIG_CHECK_STRICT` is `true` or `1`. In local development without `CONFIG_CHECK_STRICT`,
these are warnings and the backend still starts. All other configuration problems
(unrecognized env vars, missing `ENCRYPTION_KEY`, etc.) remain non-fatal warnings.

| Variable | Default | Meaning |
|---|---|---|
| `CONFIG_CHECK_STRICT` | _(unset)_ | Set to `true` or `1` to make fatal config issues exit the process **everywhere** (including dev), not just in production. `false` or `0` leaves it off. |

## OpenTelemetry tracing

The backend can export traces via OTLP/HTTP. It is **off by default** and no-ops unless an
endpoint is configured — there is no overhead when unset.

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset)_ | OTLP/HTTP traces endpoint, for example `http://otel-collector:4318/v1/traces`. Setting it enables tracing. |
| `OTEL_SERVICE_NAME` | `postmill-backend` | Service name attached to exported spans. |
| `DEV_DISABLE_OPENTELEMETRY` | _(unset)_ | When set, forces OpenTelemetry off even if an endpoint is configured (local-dev override). |

When enabled, Node auto-instrumentations (HTTP, Express/Nest, Postgres, Redis, undici, …)
are registered and traces are shut down cleanly on `SIGTERM`/`SIGINT` alongside the
graceful-shutdown path.

> Verified against v2.0.0
