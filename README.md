# Swarm Radar

**Signal-first, read-only observer for AGY `/swarm` sessions and Orca Orchestration runs.**

> **Unofficial Community Plugin**: Swarm Radar is an independent, unofficial community plugin. It is not affiliated with, sponsored by, or endorsed by Orca / Stably AI or Google Antigravity.

Swarm Radar brings clarity to multi-agent runs without injecting prompts, touching terminals, or writing to agent state. It surfaces pending decision gates, failures, and stalls first, maps complex `1×8` swarms and multi-stage orchestration DAGs cleanly across narrow sidebars or wide screens, anchors automatically to your active Orca workspace, and lets you triage attention items from the keyboard.

![Swarm Radar overview](media/cover.png)

## Key Features

- **Signal-First Focus Panel (`Swarm Radar`)**: Surfaces pending decision gates, failed dispatches, and stalled workers above compact active run summaries. Lazy-loads recent transcript steps or worker output on demand via **Inspect**, keeping payloads fast and strictly below 240 KiB.
- **High-Signal Feed (`Signals`)**: Merges Swarm board posts and Orchestration handoffs/escalations in reverse chronological order, filtering out routine heartbeat noise by default with per-member filtering.
- **Adaptive Topology Map (`Swarm Map`)**: Automatically switches between **Flow** (single-column grouped lanes with collapsed completed stages) in narrow sidebars (`< 520 px`) and a **Layered DAG** with pan/zoom, minimap, spotlighted edges, and a resizable Summary/Logs drawer on wider screens.
- **Current Workspace Auto-Anchoring**: Automatically matches the focused Orca workspace (`local`, `runtime:...`, or `ssh:...`) against active Swarm members and Orchestration workers by workspace ID, terminal ID, `::<path>` suffix, or longest-prefix path — displaying a compact **Current workspace** strip at the top of both panels.
- **Fast Keyboard Triage (`Next Attention`)**: Press `Mod+Shift+Alt+N` to cycle through pending decision gates → failures/errors → stalled active workers/members, highlighting the item and focusing its workspace or terminal in one step.
- **Deduplicated Desktop Notifications**: Optionally emits one concise desktop notification per newly appearing decision gate, failure, or stall. Persists seen keys in plugin storage and never replays historical items on startup, plugin reload, or source switch.
- **Cross-Platform Auto-Discovery**: Automatically discovers AGY swarm state under Orca's `agy-sessions` / `antigravity-acp`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, and optional user-configured extra roots across macOS, Linux, and Windows.
- **Zero Runtime Dependencies**: Built exclusively with Node.js built-ins and TypeScript.

## Installation

### From the Orca Community Marketplace

Open **Settings → Plugins → Browse** in Orca and search for **Swarm Radar**.

### Via Orca CLI

```sh
orca plugin install JonesZeng/orca-swarm-radar
```

Review the read-only permission prompt and approve with the `--approve <fingerprint>` flag printed by Orca.

### From a Local Clone

```sh
git clone https://github.com/JonesZeng/orca-swarm-radar.git
orca plugin dev load ./orca-swarm-radar
```

## Commands & Keyboard Shortcuts

| Command | Shortcut | Description |
| --- | --- | --- |
| **Swarm Radar: Focus Next Needs You / Failure / Stall** | `Mod+Shift+Alt+N` | Cycle through pending decision gates, failures, and stalls in priority order and focus the target workspace or terminal. |
| **Swarm Radar: Locate Current Workspace** | — | Highlight and inspect the active Swarm member or Orchestration worker matching your currently focused Orca workspace. |
| **Swarm Radar: Refresh Now** | — | Force-refresh local or remote state, panels, and the status bar immediately (also bound to clicking the status bar item). |

## Settings

Configure under **Settings → Plugins → Swarm Radar**:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `sourceMode` | `auto` \| `remote` \| `local` | `auto` | Observe local state first; fall back to `remoteApiUrl` only when local has no active runs and a Remote API URL is configured. When `remoteApiUrl` is empty, `auto` stays silently local. |
| `remoteApiUrl` | `string` | `""` | Optional read-only Swarm Radar HTTP+SSE endpoint(s) (comma-separated fallback URLs supported, `http://` or `https://`). |
| `extraAgyRoots` | `string` | `""` | Additional Antigravity CLI/session directories to scan for `/swarm` state (newline- or comma-separated paths; supports `~/`). |
| `notifyOnAttention` | `boolean` | `true` | Emit one deduplicated desktop notification when a new pending decision gate, failure, or stall appears. |
| `stallThresholdMin` | `integer` (`1–240`) | `10` | Flag active Swarm members or Orchestration workers with no recent activity past this threshold. |
| `activeWindowHours` | `integer` (`1–168`) | `24` | Swarms and runs updated within this window stay in Active Focus; older ones collapse into Archive. |
| `pollIntervalSec` | `integer` (`1–60`) | `3` | Background polling interval for status bar and live panel updates. |
| `enableRuntimeSocketProbe` | `boolean` | `false` | Optional read-only opt-in: read local `orca-runtime.json` (`authToken`) and query Orca's local runtime socket via read-only orchestration RPCs for live worker terminal logs until official Host APIs cover orchestration state. Disabled by default (uses read-only `orchestration.db` only). |

## Data Accessed & Privacy

Swarm Radar is strictly **read-only** for all Orca and AGY data sources and **never writes outside plugin-owned storage (`storage:own`)**.

1. **Local files & directories read (read-only)**:
   - Orca Orchestration SQLite database: `<orca-user-data>/orchestration.db`
   - AGY `/swarm` directories (JSON/JSONL state, bounded transcript tail reads, and read-only `conversation_summaries.db`):
     - `<orca-user-data>/agy-sessions/*/brain/` and `<orca-user-data>/antigravity-acp/brain/`
     - `~/.gemini/antigravity-cli/brain/`
     - `~/.gemini/antigravity/brain/`
     - Any user-configured directories in `extraAgyRoots`
2. **Optional opt-in runtime socket probe (`enableRuntimeSocketProbe`, default `false`)**:
   - **Disabled by default**: Swarm Radar does **not** read `orca-runtime.json`, does **not** read `authToken`, and does **not** open Orca's internal runtime socket unless you explicitly enable `enableRuntimeSocketProbe`.
   - **When explicitly enabled by the user**: reads `<orca-user-data>/orca-runtime.json` (`authToken` and local socket endpoint; **never** reads `deviceToken`) and invokes only strictly read-only orchestration RPCs (`orchestration.gateList`, `orchestration.workerList`, `orchestration.workerRead`, enforced by the `READ_ONLY_RUNTIME_METHODS` allowlist in `src/collectors/runtime-client.ts`) as a temporary read-only workaround until official Orca Host APIs expose orchestration state.
3. **SQLite read-only subprocess fallbacks (`src/collectors/sqlite-ro.ts`)**:
   - Prefers Node.js's built-in `node:sqlite` (`DatabaseSync` opened with `{ readOnly: true }`).
   - Only when `node:sqlite` is unavailable or blocked by read-only WAL/SHM permissions, falls back to local read-only `sqlite3 -readonly -json` or `python3` (`sqlite3` with `?mode=ro` URI) subprocesses.
4. **Network**:
   - **Zero outbound network requests** in default `local` mode or `auto` mode with an empty `remoteApiUrl`.
   - No telemetry, analytics, crash reporting, or external CDNs. Outbound HTTP/SSE calls occur only when you explicitly configure `remoteApiUrl`.

## Transparent Permissions

Swarm Radar uses the `trusted-worker` profile strictly for read-only local SQLite/JSON inspection, workspace focus, and optional notifications. It **never** requests `terminal:send`, `agent:launch`, or `workspace:create`.

| Capability | Why It Is Requested |
| --- | --- |
| `workspace:read` | Match active Swarm members and Orchestration workers to Orca workspaces and listen for `workspace.changed` auto-anchoring. |
| `workspace:write` | Used exclusively for one-click `workspace.open` and `terminal.focus` navigation from Focus cards, Swarm Map, and `Next Attention`. |
| `agent:read` | Trigger immediate snapshot refreshes when `agent.status.changed` fires. |
| `notifications:show` | Show optional deduplicated desktop notifications for newly appearing decisions, failures, or stalls (disable anytime via `notifyOnAttention`). |
| `storage:own` | Persist seen notification keys (preventing replay across restarts) and the Swarm Map drawer width preference. |
| `settings:own` | Read plugin configuration from Orca Settings. |

## Optional Standalone Read-Only Web Server

If you run Orca or AGY swarms on a remote Linux host and want to observe them from a browser or from Orca Desktop over HTTP + SSE, you can start the zero-dependency read-only web server (requires Node.js 24+):

```sh
node src/web-server.ts --host 127.0.0.1 --port 8111
```

Environment variables (all optional):

- `SWARM_RADAR_HOST` (default `127.0.0.1`)
- `SWARM_RADAR_PORT` (default `8111`)
- `SWARM_RADAR_USER_DATA_DIR` (defaults to `ORCA_USER_DATA_DIR` / `ORCA_USER_DATA_PATH` / platform Orca user-data directory)
- `SWARM_RADAR_EXTRA_AGY_ROOTS` (default `""`)
- `SWARM_RADAR_POLL_SEC` (default `3`)
- `SWARM_RADAR_STALL_MIN` (default `10`)
- `SWARM_RADAR_ACTIVE_HOURS` (default `24`)
- `SWARM_RADAR_ENABLE_RUNTIME_SOCKET_PROBE` (default `0` / disabled; set to `1` or pass `--enable-runtime-socket-probe` to opt into local read-only `orca-runtime.json` socket queries for live worker logs)

The server is strictly `GET`-only (`405 Method Not Allowed` on write methods), serves the same `Swarm Map` UI with a light/dark toggle at `/`, exposes `/healthz`, `/api/snapshot`, `/api/events` (SSE), `/api/swarm-member`, and `/api/orch-dispatch`, and can be pointed to from Orca Desktop via `remoteApiUrl`.

> **Security Warning**: Do **not** bind `--host` to a non-loopback address (such as `0.0.0.0`) on an untrusted network without placing an authenticated reverse proxy or private tunnel (for example, SSH port-forwarding or a private mesh VPN) in front of it. `/api/snapshot`, `/api/swarm-member`, and `/api/orch-dispatch` serve local session metadata, board posts, and transcript tails without built-in authentication.

## Development & Verification

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
node scripts/audit-ui.mjs
```

## License

[MIT](LICENSE)
