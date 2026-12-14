# antigravity-fleet

**Open-source Control Plane engine for managing multi-machine, containerized, and cloud Remote Agents [Antigravity](https://antigravity.google) fleets.**

Sync universal rules, skills, hooks, and posture guardrails from a private Git repo across native workstations, isolated Debian Docker agents, and Google Remote Agents — monitored through a **movable zero-dependency Tailscale Hub** (`svc:agy-hub`) and a native **Antigravity MCP App** (`fleet-dashboard`).

- **Multi-Machine + Isolated Containers**: Bootstrap native Windows/macOS/Linux hosts and spawn isolated container agents (`dev`, `ops`, `sandbox`) with strict memory boundaries and forbidden-plugin guardrails — without ever overwriting local `config.json`, `mcp_config.json`, or OAuth tokens.
- **Remote Agents Cloud Parity**: Build consolidated `remote-GEMINI.md` bundles and track skill/SHA drift plus `remoteProjects` alongside your local and SSH Antigravity workspaces.
- **Movable Tailscale Hub (`svc:agy-hub`)**: Zero external root dependencies (pure Node 24 ESM + offline HTML dashboard). Move the Hub between hosts with `tailscale serve drain` and zero client reconfiguration.
- **Native Antigravity MCP App**: Inspect your Fleet Matrix, Projects Matrix, and live interactive SVG Config Resolution Topology directly inside Antigravity (desktop or narrow side-pane) with automatic local audit fallback when offline.

---

## Dashboard Preview

All screenshots below were captured from `npm run demo` using 100% synthetic `acme/*` and `example.ts.net` data.

### Fleet Matrix & Live Config Resolution Topology

Select any instance to trace how `base/`, `profiles/<name>`, memory mounts, and instance-local `config.json` & plugins merge into effective runtime state — with instant policy drift alerts (`turbo` vs. `proceed-in-sandbox`, forbidden `gmail` plugin) and one-click fix commands.

![Fleet Matrix and Config Resolution Topology](docs/screenshots/fleet-topology.png)

### Projects Matrix & Project Config Topology

Correlate Antigravity local/SSH projects, Cloud Remote Agents `remoteProjects`, and GitHub repositories behind 5 source filter pills (`Antigravity`, `Local & Hosts`, `Remote Cloud`, `GitHub Repos`, `All`), and inspect `AGENTS.md`, `.agents/rules`, `.agents/skills`, and `.agents/environment.json` flowing into mounted instances.

![Projects Matrix and Project Config Topology](docs/screenshots/projects-topology.png)

### Narrow / Antigravity Side-Pane Responsive View

Adapts automatically inside narrow Antigravity side panes or mobile viewports with a vertical Config Resolution Chain and `← Back` master-detail navigation.

<p align="center">
  <img src="docs/screenshots/side-pane-mobile.png" alt="Antigravity side-pane responsive Config Resolution Chain" width="380" />
</p>

---

## Architecture: 3-Repo Split Pattern

`antigravity-fleet` keeps generic orchestration code public and strictly decoupled from your personal fleet inventory, rules, and memory:

| Repository | Visibility | Role |
| :--- | :--- | :--- |
| **`bigsasi/antigravity-fleet`** *(this repo)* | **Public** (MIT) | Control Plane engine: `lib/`, `scripts/`, movable `hub/`, `containers/`, `plugins/fleet-dashboard/` MCP App, generic project templates, and synthetic `examples/`. |
| **`your-org/your-config`** | **Private** | Personal data repo: `fleet.json` (hosts, instances, `remoteProjects`), `remote-sync.json`, `base/` rules/skills/hooks, `profiles/`, and personal project templates. |
| **`your-org/your-memory`** | **Private** | Personal memory repo: mounted RW on trusted native machines (`shared`), exposed as read-only `preferences.md` + isolated per-agent volume in containers (`isolated`), or attached in Remote Agents (`attached`). |

```text
  [Private Config Repo]       [Private Memory Repo]       [Instance-Local State]
  base/ + profiles/<name>     shared / isolated mount     config.json & plugins (never overwritten)
             \                          |                          /
              +-------------------------+-------------------------+
                                        v
                     Effective Antigravity Instance Runtime
                       (native host | Docker container | cloud)
                                        |
                      audit.mjs --push  |  (scoped token or Tailscale identity)
                                        v
                Movable Tailscale Hub (https://agy-hub.<tailnet>.ts.net)
                        |                              |
             Offline Web Dashboard          Antigravity MCP App Plugin
                (GET /)                     (plugins/fleet-dashboard)
```

---

## Quickstart

Requires **Node.js 24+**. Root `lib/`, `scripts/`, and `hub/` have **zero external npm dependencies**.

### 1. Try the Interactive Synthetic Demo

Launch the Hub immediately with realistic synthetic hosts (`workstation`, `linux-srv`, `laptop`, `remote-agents`), policy violations, stale cache, and `acme/*` projects — no config repo or Tailscale required:

```bash
git clone https://github.com/bigsasi/antigravity-fleet.git
cd antigravity-fleet
npm run demo
# Open the logged http://127.0.0.1:8787 URL in your browser
```

### 2. Pair With Your Private Config Repo

Create a private config repo (e.g. `your-org/your-config`) using `examples/` as a starting point (`fleet.example.json` → `fleet.json`, `remote-sync.example.json` → `remote-sync.json`, `base/`, `profiles/`), then clone both repos side-by-side under `~/.antigravity-src/`:

```bash
mkdir -p ~/.antigravity-src
git clone https://github.com/bigsasi/antigravity-fleet.git ~/.antigravity-src/antigravity-fleet
git clone https://github.com/your-org/your-config.git      ~/.antigravity-src/antigravity-config
```

Bootstrap your machine (pass `--dry-run` first to preview changes):

```bash
node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs \
  --config-root ~/.antigravity-src/antigravity-config \
  --instance workstation/default \
  --profile personal \
  --dry-run
```

Run without `--dry-run` to apply base rules/skills/hooks, install the `fleet-dashboard` MCP App, and record `.instance.json` (`bootstrap.mjs` **never** overwrites `config.json`, `mcp_config.json`, or credentials/tokens).

Run a local audit or push telemetry to your Hub:

```bash
node ~/.antigravity-src/antigravity-fleet/scripts/audit.mjs \
  --config-root ~/.antigravity-src/antigravity-config \
  --push
```

> **Tip:** Set `AGY_CONFIG_ROOT=~/.antigravity-src/antigravity-config` to omit `--config-root` on subsequent commands.

To keep Cloud Remote Agents in sync, build the consolidated bundle and update `remote-sync.json`:

```bash
node ~/.antigravity-src/antigravity-fleet/scripts/bootstrap.mjs \
  --config-root ~/.antigravity-src/antigravity-config \
  --build-remote-bundle
```

### 3. Expose & Move the Hub via Tailscale Services

Start the Hub bound strictly to loopback (`127.0.0.1:8787`) and publish it under a virtual Tailscale Service (`svc:agy-hub`):

```bash
node ~/.antigravity-src/antigravity-fleet/hub/server.mjs \
  --config-root ~/.antigravity-src/antigravity-config &

tailscale serve --service=svc:agy-hub --https=443 http://127.0.0.1:8787
```

Every client (`audit.mjs --push`, `/onboard.ps1`, `/onboard.sh`, and the MCP App) resolves `https://agy-hub.<your-tailnet>.ts.net` dynamically via Tailscale MagicDNS — zero hardcoded hostnames.

**Move the Hub to another machine with zero client reconfiguration:**

```bash
# 1. On the old Hub host: drain the virtual service
tailscale serve drain svc:agy-hub

# 2. On the new Hub host: start the Hub and bind svc:agy-hub
node ~/.antigravity-src/antigravity-fleet/hub/server.mjs \
  --config-root ~/.antigravity-src/antigravity-config &
tailscale serve --service=svc:agy-hub --https=443 http://127.0.0.1:8787
```

See [hub/README.md](hub/README.md) for Docker deployment, Tailscale sidecar mode, scoped bearer tokens (`AGY_REPORT_TOKENS`), and the full HTTP API.

### 4. Spawn Isolated Containerized Agents

Generate a hardened Debian agent Compose file parameterized from your profile (`dev`, `ops`, `sandbox`, or `personal`) with read-only `preferences.md` + an isolated per-agent memory volume:

```bash
node ~/.antigravity-src/antigravity-fleet/scripts/spawn-agent.mjs \
  --name dev \
  --profile dev \
  --workspace ~/code/web-app \
  --config-root ~/.antigravity-src/antigravity-config

docker compose -f docker-compose.dev.yml up -d --build
```

Pass `--tailscale-sidecar` to give the container its own Tailscale identity instead of binding a localhost SSH port, or `--dry-run` to inspect the generated YAML first.

### 5. Install the Antigravity MCP App (`fleet-dashboard`)

Running `scripts/bootstrap.mjs` automatically installs `plugins/fleet-dashboard/` into `~/.gemini/config/plugins/fleet-dashboard/` and persists `runtime-paths.json` so the MCP server finds both your public engine and private config repo.

To rebuild the self-contained offline MCP App UI bundle after modifying `plugins/fleet-dashboard/app/client.mjs`:

```bash
cd plugins/fleet-dashboard
npm install
node build.mjs
```

When invoked from Antigravity, the MCP App auto-discovers `svc:agy-hub` over Tailscale and falls back seamlessly to a local read-only audit + GitHub scan if the Hub is unreachable.

---

## Repository Layout

```text
antigravity-fleet/
├── lib/                       # Zero-dep ESM core (paths, schema, policy, hub discovery, project registry)
├── scripts/                   # bootstrap.mjs, audit.mjs, spawn-agent.mjs
├── hub/                       # Movable Tailscale Hub server, atomic store, GitHub scanner, offline UI, --demo seed
├── plugins/fleet-dashboard/   # Antigravity MCP App plugin (stdio MCP server + bundled offline HTML UI)
├── containers/                # Hardened Debian agent Dockerfile, entrypoint, Compose template
├── templates/project/         # Generic project AGENTS.md & .agents/environment.json starters
├── examples/                  # 100% synthetic acme/example.ts.net config repo starter & --demo fixture
├── docs/screenshots/          # Synthetic demo screenshots
└── tests/                     # Unit, integration, MCP App, and automated privacy gate suites
```

---

## Running Tests

```bash
npm test
```

Runs all Node test suites (`tests/*.test.mjs`), including `tests/privacy.test.mjs` which audits every non-gitignored file (including built HTML bundles) to guarantee zero secrets, personal paths, tailnets, or external CDN links.

---

## License

[MIT](LICENSE)
