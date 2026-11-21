---
title: Quota-Aware Provider Routing
description: Smoothly blend a quota-constrained primary provider with a rate-limited secondary provider using background quota monitoring and dynamic plugins.
sidebar_position: 11
---

# Quota-Aware Provider Routing

OpenDuck's `quota_router` provider (`QuotaRouterProvider`) dynamically balances traffic between a **primary** provider with finite plan/account quota (such as Volcengine Ark) and a **secondary** provider with local rate limits (such as NVIDIA NIM at 40 RPM).

Instead of waiting until quota hits 100% and failing over abruptly, `QuotaRouterProvider` continuously adjusts routing weights based on real-time quota pressure, time-window pacing, task tiering, and a local sliding-window rate limiter.

## Architecture Overview

```
Agent Loop (agent.rs / state_machine)
  └── QuotaRouterProvider (impl Provider)
        ├── QuotaRoutingPolicy (Pressure + Pacing + Task Tiering + Smooth WRR)
        ├── LocalRateLimiter (Sliding-Window RPM Guard, persisted to disk)
        ├── ObservedStream (TTFT / 429 Observer + Pre-First-Token Fallback)
        └── QuotaStateStore (In-memory RwLock + quota_state.json snapshot)
              ▲
              │ Periodic & debounced fast refresh
        QuotaMonitorService (Background Tokio Poller)
              └── QuotaProbeRegistry
                    ├── ArkQuotaProbe (Built-in HMAC-SHA256)
                    ├── RateLimitProbe (Built-in Local RPM/TPM)
                    └── CommandQuotaProbe (JSON-over-stdio Plugins)
```

### Key Design Properties

- **Zero network I/O on the hot path**: `QuotaRouterProvider::stream()` reads only the in-memory `QuotaSnapshot` and local sliding-window rate limiter—it never blocks an LLM request waiting on a quota API.
- **Smooth Weighted Round-Robin (WRR)**: Traffic shifts gradually across four pressure bands using a deterministic deficit counter rather than sudden hard cutovers.
- **Task-importance tiering**: Simple, tool-free `Auxiliary` requests (≤ 2 messages and `< 1500` total chars) offload to the secondary backend early (`pressure >= 0.30`), while complex `MainLoop` requests (with tools and `>= 6` messages) receive a `+0.20` primary weight boost when primary quota is not exhausted.
- **Cross-process persistence**: Quota snapshots and secondary RPM timestamps are persisted to disk (`~/.cache/openduck/quota_state.json` and `quota_ratelimit.json` by default) so short-lived CLI invocations respect recent rate-limit history.

## How Routing Decisions Work

### 1. Pressure & Pacing

For each active `QuotaWindow` in the primary provider's `QuotaSnapshot`:

- Base utilization is `used_ratio` (clamped to `[0.0, 1.0]`).
- When `pacing_enabled` is `true` and `reset_at` + `window_secs` are available, `QuotaRoutingPolicy` projects burn rate against elapsed window time and adds up to `+0.20` pressure if the current burn rate would exhaust the window before reset.
- The provider's overall pressure is the maximum pressure across its non-expired windows.
- If the snapshot is **stale** (older than `stale_after_secs`), pressure falls back conservatively to `soft_pressure` (`0.50`) without blocking inference.

### 2. Four-Band Weight Curve

| Pressure Range | Primary Weight (`w_primary`) | Behavior |
| --- | --- | --- |
| `< soft_pressure` (`0.50`) | `1.00` (100%) | Normal operation on primary. |
| `soft_pressure` to `tight_pressure` (`0.50` – `0.80`) | `0.90` → `0.40` (linear) | Gradual blending toward secondary. |
| `tight_pressure` to `exhaust_pressure` (`0.80` – `0.92`) | `0.40` → `0.15` (linear) | Heavy offloading to secondary while preserving primary for complex turns. |
| `>= exhaust_pressure` (`0.92`) or `Exhausted` | `0.00` (0%) | Full offload to secondary. |

### 3. Secondary Rate-Limit Guard & Cooldowns

Before dispatching to the secondary backend, `QuotaRouterProvider` checks `LocalRateLimiter`:

- **Below `soft_rpm`** (default `34` RPM): request proceeds immediately.
- **Between `soft_rpm` and `hard_rpm`** (default `34` – `38` RPM): if primary is still available, the request is redirected back to primary; if primary is exhausted or in cooldown, soft-burst admission is allowed.
- **At or above `hard_rpm`**: redirects to primary if available, or waits briefly (bounded to `5s`) when primary is unavailable.
- **429 / Availability Errors / Timeouts**: places the failing backend in cooldown (`15s` by default), triggers a debounced fast quota refresh, and performs a single pre-first-token fallback to the other backend if no output tokens have been emitted yet.

## Configuration

Set `OPENDUCK_PROVIDER=quota_router` and `OPENDUCK_MODEL=auto` (or `primary` / `secondary`, or set `QUOTA_ROUTER_MODE` to `pin:<backend_id>`).

| Key | Default | Description |
| --- | --- | --- |
| `QUOTA_ROUTER_PRIMARY_PROVIDER` | `ark` | Primary provider ID. |
| `QUOTA_ROUTER_PRIMARY_MODEL` | `doubao-seed-2.0-code` | Primary model name. |
| `QUOTA_ROUTER_SECONDARY_PROVIDER` | `nvidia` | Secondary provider ID. |
| `QUOTA_ROUTER_SECONDARY_MODEL` | `z-ai/glm-4.7` | Secondary model name. |
| `QUOTA_ROUTER_MODE` | `auto` | `auto` or `pin:<backend_id>` (e.g., `pin:primary` or `pin:secondary`). |
| `QUOTA_ROUTER_PRIMARY_PROBE_TYPE` | `ark` | Built-in probe type: `ark`, `rate_limit`, or `command`. |
| `QUOTA_ROUTER_PRIMARY_PROBE_ENDPOINT` | — | Optional custom base URL for the primary probe. |
| `QUOTA_ROUTER_SECONDARY_RPM` | `40` | Hard RPM ceiling for the secondary sliding-window limiter. |
| `QUOTA_ROUTER_SECONDARY_SOFT_RPM` | `34` | Soft RPM threshold where traffic shifts back to primary if available. |
| `QUOTA_ROUTER_SECONDARY_HARD_RPM` | `38` | Hard RPM threshold where non-emergency secondary traffic is shed. |
| `QUOTA_ROUTER_SOFT_PRESSURE` | `0.50` | Pressure threshold to begin blending secondary traffic. |
| `QUOTA_ROUTER_TIGHT_PRESSURE` | `0.80` | Pressure threshold for heavy secondary offloading. |
| `QUOTA_ROUTER_EXHAUST_PRESSURE` | `0.92` | Pressure threshold considered exhausted. |
| `QUOTA_ROUTER_POLL_INTERVAL_SECONDS` | `90` | Background quota polling interval in seconds (minimum `10`). |
| `QUOTA_ROUTER_STATE_FILE` | `~/.cache/openduck/quota_state.json` | Path for persisting quota snapshots (`quota_ratelimit.json` is stored alongside it). |

### Volcengine Ark Built-in Probe Credentials

When `QUOTA_ROUTER_PRIMARY_PROBE_TYPE=ark`, `ArkQuotaProbe` signs requests using Volcengine V4-style HMAC-SHA256. Store `VOLC_ACCESSKEY` and `VOLC_SECRETKEY` in OpenDuck's secret store or environment variables (never commit credential files to Git).

### Example Configuration

```bash
export OPENDUCK_PROVIDER=quota_router
export OPENDUCK_MODEL=auto
export QUOTA_ROUTER_PRIMARY_PROVIDER="ark"
export QUOTA_ROUTER_PRIMARY_MODEL="doubao-seed-2.0-code"
export QUOTA_ROUTER_SECONDARY_PROVIDER="nvidia"
export QUOTA_ROUTER_SECONDARY_MODEL="z-ai/glm-4.7"
export QUOTA_ROUTER_SECONDARY_RPM="40"
export QUOTA_ROUTER_POLL_INTERVAL_SECONDS="90"
```

## Dynamic Quota Plugins (JSON-over-stdio)

You can monitor quota for any custom provider without recompiling OpenDuck by adding executable **JSON-over-stdio** plugins.

### Discovery Paths

`QuotaProbeRegistry` discovers `plugin.json` manifests in:

1. `~/.config/openduck/quota_plugins/<plugin_name>/plugin.json` (global)
2. `<workspace>/.openduck/quota_plugins/<plugin_name>/plugin.json` (workspace-local; overrides global plugins with the same `id`)

### Manifest Format (`plugin.json`)

```json
{
  "schema_version": 1,
  "id": "openrouter-quota",
  "provider_id": "openrouter",
  "command": ["python3", "probe.py"],
  "poll_interval_secs": 120,
  "timeout_secs": 15,
  "required_secrets": ["OPENROUTER_API_KEY"],
  "config": {
    "endpoint": "https://openrouter.ai/api/v1/auth/key"
  }
}
```

### Execution Contract

1. OpenDuck spawns `command` in a cleared environment (`env_clear()`), passing only `PATH`, `HOME`, and the declared `required_secrets` (least privilege).
2. OpenDuck writes a request JSON object to `stdin`:
   ```json
   {
     "action": "check_quota",
     "provider_id": "openrouter",
     "config": {
       "endpoint": "https://openrouter.ai/api/v1/auth/key"
     }
   }
   ```
3. The plugin writes a normalized `QuotaSnapshot` JSON object to `stdout` (capped at 256 KiB) and exits with status `0`. Non-zero exits or timeouts trigger exponential backoff (`30s -> 60s -> 120s -> 300s`).
