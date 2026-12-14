# Antigravity Fleet Hub (`agy-hub`)

Zero-dependency Node 24 ESM control plane and offline Web Dashboard for the Antigravity Fleet. Tracks live instance telemetry snapshots, policy drift against your private `fleet.json` and `profiles/`, project `AGENTS.md` / `.agents/` compliance across machines and GitHub, and serves dynamic onboarding scripts with zero hardcoded hostnames.

---

## Quick Start

### Interactive Synthetic Demo (No Setup Required)

```bash
npm run demo
# or directly:
node hub/server.mjs --demo
```

Starts the Hub seeded with 100% synthetic `acme/*` projects and `example.ts.net` instances (including live policy violations, stale laptop cache, and Remote Cloud parity drift) in an isolated temp store.

### Paired With Your Private Config Repo (Native Node 24)

```bash
node hub/server.mjs --config-root ~/.antigravity-src/antigravity-config
```

By default the Hub binds strictly to loopback (`http://127.0.0.1:8787`) and persists snapshots atomically to `~/.cache/antigravity/hub/snapshots.json`.

Open `http://127.0.0.1:8787` in a browser to inspect the live Control Plane Matrix and interactive Selection Config Topology.

---

## Expose via Tailscale Services (Recommended)

Publish the loopback Hub on your private Tailnet under a movable virtual service name (`svc:agy-hub`) with automatic HTTPS and Tailscale identity headers (`Tailscale-User-Login`):

```bash
tailscale serve --service=svc:agy-hub --https=443 http://127.0.0.1:8787
```

All agents, onboarding scripts, and the Antigravity MCP App automatically discover `https://agy-hub.<your-tailnet>.ts.net` via Tailscale MagicDNS — no hostnames or IPs are hardcoded anywhere.

---

## Moving the Hub Between Hosts (Zero Client Edits)

Because clients resolve `svc:agy-hub` dynamically through Tailscale MagicDNS, you can move the Hub to any other machine or VM without changing a single client config:

1. **Drain the service on the current Hub host:**
   ```bash
   tailscale serve drain svc:agy-hub
   ```
2. *(Optional)* Copy the persisted snapshot store (`snapshots.json` from `AGY_HUB_DATA_DIR`) to the new host if you want to preserve cached offline snapshots immediately; otherwise online machines repopulate automatically on their next `audit.mjs --push`.
3. **Start the Hub and bind `svc:agy-hub` on the new host:**
   ```bash
   node hub/server.mjs --config-root ~/.antigravity-src/antigravity-config &
   tailscale serve --service=svc:agy-hub --https=443 http://127.0.0.1:8787
   ```
4. Verify health from any Tailnet device:
   ```bash
   curl -fsS https://agy-hub.<your-tailnet>.ts.net/api/health
   ```

---

## Portable Docker Deployment

### Mode A: Container + Host `tailscale serve` (Default)

```bash
AGY_CONFIG_DIR=~/.antigravity-src/antigravity-config \
  docker compose -f hub/docker-compose.yml up -d --build
tailscale serve --service=svc:agy-hub --https=443 http://127.0.0.1:8787
```

The container maps port `8787` exclusively to `127.0.0.1:8787` on the host and bind-mounts your private config repo read-only at `/config`.

### Mode B: Container + Optional Tailscale Sidecar (`TS_HOSTNAME=agy-hub`)

For hosts without a host-level Tailscale daemon, run the bundled `tailscale` sidecar profile:

```bash
TS_AUTHKEY=<your-tailscale-auth-key> \
GH_TOKEN=<your-github-token> \
AGY_CONFIG_DIR=~/.antigravity-src/antigravity-config \
docker compose -f hub/docker-compose.yml --profile tailscale up -d --build
```

Then publish HTTPS inside the sidecar:

```bash
docker exec agy-hub-tailscale tailscale serve --bg --https=443 http://127.0.0.1:8787
```

---

## Authentication & Security Boundary

Read endpoints (`GET /`, `/api/health`, `/api/fleet`, `/api/projects`, `/onboard.ps1`, `/onboard.sh`) assume the Hub is only reachable via loopback or your private Tailnet.

Mutating endpoints (`POST /api/report`, `POST /api/refresh`) enforce an explicit security boundary:

1. **Direct loopback without proxy headers** (`127.0.0.1` / `::1` and no `X-Forwarded-For` / `Forwarded` / `X-Real-IP` / `Via` / `X-Forwarded-Host`) — allowed with full scope (`*`).
2. **Tailscale Serve identity header** (`Tailscale-User-Login` arriving over loopback from `tailscale serve`) — allowed with full scope (`*`). Spoofed headers from non-loopback sockets are rejected.
3. **Scoped Bearer tokens** (`Authorization: Bearer <token>` matched in constant time against `AGY_REPORT_TOKENS`) — ideal for isolated/untrusted containers:
   ```bash
   export AGY_REPORT_TOKENS='{"tok-sandbox-secret":"host/sandbox","tok-admin-secret":"*"}'
   ```
   - A token scoped to `"host/sandbox"` can **only** submit snapshots whose `identity.instanceId === "host/sandbox"` (HTTP `403` on any other `instanceId`, and HTTP `403` on `POST /api/refresh`).
   - Invalid or missing credentials on non-loopback / proxied requests fail with HTTP `401`.

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGY_HUB_HOST` | `127.0.0.1` | Bind address for HTTP server |
| `AGY_HUB_PORT` | `8787` | Bind port for HTTP server |
| `AGY_HUB_DATA_DIR` | `~/.cache/antigravity/hub` | Directory for atomic `snapshots.json` |
| `AGY_CONFIG_ROOT` | `~/.antigravity-src/antigravity-config` | Path to private `antigravity-config` repo |
| `AGY_CONFIG_REPO` | `fleet.json repos.config` | Fallback `owner/repo` for `/onboard.*` scripts |
| `AGY_ENGINE_REPO` | `bigsasi/antigravity-fleet` | Engine `owner/repo` cloned by `/onboard.*` scripts |
| `AGY_MEMORY_DIR` | `~/memory` | Optional local memory repo for target SHA |
| `AGY_REPORT_TOKENS` | *(empty)* | JSON map `{ "<token>": "<instanceId>" \| "*" }` |
| `AGY_GITHUB_OWNER` | owner from `fleet.json` | GitHub owner/org scanned via `gh` CLI |
| `GH_TOKEN` | *(optional)* | GitHub token for `gh` CLI inside containers |

---

## HTTP API Endpoints

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /` | Private | Self-contained offline Web Dashboard (zero CDN deps) |
| `GET /api/health` | Private | Hub liveness, active host, Tailscale DNS, target SHAs, instance count |
| `GET /api/fleet` | Private | Merged snapshots + `fleet.json` declared instances + Tailscale status + policy violations + `baseInventory` + `profiles` + `remoteParity` |
| `GET /api/projects` | Private | Correlated local + GitHub repositories with `evaluateProject()` compliance & explicit degraded GitHub banner metadata |
| `POST /api/report` | Required | Validates snapshot (`validateSnapshot`), enforces token scope, persists atomically, returns `{ ok, instanceId, evaluation }` |
| `POST /api/refresh` | Required (`*`) | Forces fresh Tailscale peer & GitHub repo scan |
| `GET /onboard.ps1` | Private | Dynamic Windows PowerShell onboarding script cloning engine + config repos |
| `GET /onboard.sh` | Private | Dynamic POSIX shell onboarding script cloning engine + config repos |
