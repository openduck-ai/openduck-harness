# Quota-Aware LLM Provider & Dynamic Quota Monitoring Design

This document proposes an architecture built on OpenDuck's existing `Provider` abstraction and adaptive routing infrastructure (`crates/openduck-providers/src/adaptive/mod.rs`, `crates/openduck/src/providers/adaptive_def.rs`, `crates/openduck/src/agents/routing.rs`) to deliver:

1. **An extensible periodic provider quota monitoring subsystem** — initially supporting Volcengine Ark natively, and later supporting arbitrary providers via dynamic plugins;
2. **A quota-aware dynamic routing provider (`QuotaRouterProvider`)** — blending a stronger, quota-constrained primary provider (e.g., Ark) with a rate-limited secondary provider (e.g., NVIDIA NIM at 40 RPM) smoothly based on real-time quota pressure.

> **Agent Loop Parity Note:** Because routing lives entirely inside the `Provider` trait layer, both the legacy agent loop (`crates/openduck/src/agents/agent.rs`) and the new state machine (`crates/openduck/src/agents/state_machine/`) automatically receive identical quota-aware routing behavior without duplicating logic.

---

## 1. High-Level Architecture

```mermaid
flowchart TD
    Agent["Agent Loop (agent.rs / state_machine)"] --> Router["QuotaRouterProvider (impl Provider)"]
    Router --> Policy["QuotaRoutingPolicy (Pressure + Weighted Blending + Task Tiering)"]
    Router --> Limiter["LocalRateLimiter (NVIDIA 40 RPM Sliding Window)"]
    Router --> Observed["ObservedStream (TTFT/429 Observer + Pre-First-Token Fallback)"]

    Policy -.->|"Microsecond in-memory read"| Store["QuotaStateStore (RwLock + Disk Snapshot)"]
    Manager["QuotaMonitorService (Background Tokio Poller)"] -->|"Periodic updates"| Store
    Observed -.->|"429 / Every N requests triggers fast refresh"| Manager

    Manager --> Registry["QuotaProbeRegistry"]
    Registry --> ArkProbe["Built-in: ArkQuotaProbe (Rust HMAC-SHA256)"]
    Registry --> LocalProbe["Built-in: RateLimitProbe (Local RPM/TPM)"]
    Registry --> PluginProbe["Dynamic: CommandQuotaProbe (JSON-over-stdio Plugin)"]

    PluginProbe --> P1["~/.config/openduck/quota_plugins/xxx/"]
    Router --> SubArk["Backend: ark (OpenAI-compatible)"]
    Router --> SubNv["Backend: nvidia (nvidia.json)"]
```

### Core Design Principles
- **Zero network I/O on the hot path**: `QuotaRouterProvider::stream()` only reads the in-memory `QuotaSnapshot` and local sliding-window rate limiter. It never blocks an LLM request waiting on a control-plane quota API.
- **Dual-track extensibility (Built-in + Dynamic Plugins)**: Core/high-frequency probes (Ark control-plane API, local RPM limiter) are implemented natively in Rust with zero external runtime dependencies. Additional providers can be added via hot-pluggable **JSON-over-stdio executable plugins** written in any language (Python, Shell, Node, Go, Rust) without recompiling OpenDuck.
- **Smooth blending instead of hard cutovers**: Traffic weights adjust continuously based on quota utilization and time-window pacing, combined with task-importance tiering (`MainLoop` vs `Auxiliary`) so scarce Ark quota is reserved for higher-value reasoning.
- **Cross-process / short-lived CLI friendliness**: Quota snapshots and NVIDIA's local 60-second RPM timestamps are persisted to a lightweight cache file (`~/.cache/openduck/quota_state.json`) so consecutive short CLI invocations still respect recent rate-limit history.

---

## 2. Unified Quota Data Model

Different providers expose very different quota semantics (e.g., Ark provides multi-window usage percentages with reset timestamps; NVIDIA enforces a 40 RPM rate limit; other providers may expose USD credits or token budgets). All of these normalize into a single `QuotaSnapshot`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaHealth {
    Healthy,   // Ample quota remaining
    Tight,     // Elevated pressure; begin blending secondary backends
    Exhausted, // Quota depleted or plan inactive
    Unknown,   // Not yet fetched or expired
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaWindow {
    /// Window identifier, e.g. "session", "weekly", "monthly", "rpm", "tpm", "balance"
    pub name: String,
    /// Normalized utilization ratio in [0.0, 1.0+], e.g. Ark 13.33% -> 0.1333
    pub used_ratio: f64,
    /// Optional raw values for UI display and debugging
    pub used: Option<f64>,
    pub limit: Option<f64>,
    pub unit: QuotaUnit, // Percent | Requests | Tokens | Credits
    /// Window reset timestamp (UTC)
    pub reset_at: Option<DateTime<Utc>>,
    /// Total window duration for pacing/burn-rate calculation (e.g. weekly = 7d, monthly = 30d, rpm = 60s)
    pub window_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaSnapshot {
    pub provider_id: String,
    pub plan_status: Option<String>, // e.g. Ark "Running"
    pub health: QuotaHealth,
    pub windows: Vec<QuotaWindow>,
    pub fetched_at: DateTime<Utc>,
    pub stale_after_secs: u64,
    pub source: QuotaSource, // RemotePoll | LocalLimiter | ResponseHeader
    pub raw_summary: Option<String>,
}
```

---

## 3. Periodic Quota Monitoring & Dynamic Plugin Mechanism

### 3.1 `QuotaProbe` Trait
Both built-in probes and dynamic external plugins implement the same trait under `crates/openduck-providers/src/quota/`:

```rust
#[async_trait]
pub trait QuotaProbe: Send + Sync {
    fn id(&self) -> &str;
    fn provider_id(&self) -> &str;
    fn poll_interval(&self) -> Duration;
    async fn fetch_quota(&self) -> anyhow::Result<QuotaSnapshot>;
}
```

### 3.2 Phase 1 Built-in Probe: Volcengine Ark (`ArkQuotaProbe`)
Modeled directly after `ark-plan-quota-query-2.py`, implemented natively in Rust using `hmac`, `sha2`, and `reqwest`:
- **Endpoint**: `https://ark.cn-beijing.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01` (optionally configurable to `Action=GetAFPUsage` for Agent Plan).
- **Authentication**: Volcengine V4-style HMAC-SHA256 signing (`X-Date`, `X-Content-Sha256`, `Authorization`).
- **Credential handling**: Reads `VOLC_ACCESSKEY` and `VOLC_SECRETKEY` from OpenDuck's secret store (`Config::get_secret`) or environment variables.
  > **Security Warning:** Never commit raw credential files (such as `AccessKey.txt`) to Git. Store AK/SK in the OpenDuck secret store or an ignored `.env` file.
- **Response mapping**:
  - `Result.Status != "Running"` maps to `QuotaHealth::Exhausted`.
  - Each entry in `QuotaUsage[]`: `used_ratio = Percent / Cap.max(1.0)`.
  - `ResetTimestamp > 0` maps to `Some(DateTime::from_timestamp(ts, 0))`.
  - Default `window_secs`: `session` (5h or configured), `weekly` (`604800`), `monthly` (`2592000`).

### 3.3 Dynamic Plugin Protocol (JSON-over-stdio)
To support new providers without recompiling OpenDuck (e.g., OpenRouter, DeepSeek, Anthropic, custom enterprise gateways), `QuotaProbeRegistry` discovers executable plugins from:
1. `~/.config/openduck/quota_plugins/<plugin_name>/plugin.json`
2. `<workspace>/.openduck/quota_plugins/<plugin_name>/plugin.json` (workspace overrides global)

**Example `plugin.json` manifest:**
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

**Execution contract (`CommandQuotaProbe`):**
- Spawns `command` with strict timeout and output-size limits.
- Injects only the declared `required_secrets` via environment variables (least privilege).
- Writes request JSON to `stdin`: `{"action": "check_quota", "provider_id": "...", "config": {...}}`.
- Parses normalized `QuotaSnapshot` JSON from `stdout`. Non-zero exit codes or timeouts log `stderr` and trigger exponential backoff.
- Existing scripts like `ark-plan-quota-query-2.py` can also be wrapped with a thin adapter script to validate the plugin pipeline end-to-end.

### 3.4 Background Poller & Debounced Fast Refresh (`QuotaMonitorService`)
- **Scheduled polling**: Each probe polls on its own interval (default `60s–180s` with ±10% jitter), backing off exponentially (`30s -> 60s -> 120s -> 300s`) on failures.
- **Event-driven fast refresh**: Every `N` completed Ark requests (default `10`) or upon receiving an upstream HTTP `429`, a `Notify` signal schedules an immediate async refresh, debounced by `min_refresh_interval = 15s` to protect the control-plane API.
- **Stale fallback**: If the control-plane API is unreachable past `stale_after_secs` (e.g., 10 minutes), the snapshot is marked `stale` and the router falls back to conservative default weights without blocking inference.

---

## 4. Quota-Aware Dynamic Routing & `QuotaRouterProvider`

### 4.1 Relationship to Existing `AdaptiveProvider`
The existing `AdaptiveProvider` (`crates/openduck-providers/src/adaptive/mod.rs`) focuses on two-model off-peak / TTFT-latency switching. To preserve its semantics while enabling multi-backend quota-weighted blending, we introduce a dedicated composite provider:
- **Core crate module**: `crates/openduck-providers/src/quota_router/`
- **Provider definition**: `crates/openduck/src/providers/quota_router_def.rs` (registered as `quota_router` in `crates/openduck/src/providers/init.rs`)
- **Shared infrastructure**: Reuses `ObservedStream` (for pre-first-token automatic fallback), `CandidateTarget`, and `ProviderRoutingStatus`.

### 4.2 Routing Algorithm (Ark + NVIDIA 40 RPM Example)

#### Step 1: Compute Primary Provider (Ark) Pressure `pressure` in `[0.0, 1.0]`
Raw `used_ratio` alone is insufficient — using 80% of a weekly quota on Sunday night is healthy, whereas hitting 50% on Monday morning risks early exhaustion. We combine **absolute utilization** with **time-window pacing (burn rate)**:

For each active window $w$ (`session`, `weekly`, `monthly`):
1. **Absolute pressure**: $P_{\text{abs}}(w) = u_w$
2. **Pacing pressure** (when `reset_at` and `window_secs` are present):
   - Elapsed fraction of window: $t_w = \text{clamp}\left(\frac{\text{window\_secs} - (\text{reset\_at} - \text{now})}{\text{window\_secs}},\ 0.05,\ 1.0\right)$
   - Projected end-of-window usage: $\hat{u}_w = \frac{u_w}{t_w}$
   - When $\hat{u}_w > 1.0$ (burning faster than sustainable), add a bounded pacing boost so the router starts conserving quota early instead of hitting a cliff at 95%.
3. **Effective pressure**: $P_{\text{ark}} = \max_w P(w)$ (or `1.0` immediately if `plan_status != "Running"`).

#### Step 2: Map Pressure to Continuous Blending Weight (`w_ark`)

| Pressure Band ($P_{\text{ark}}$) | State | Ark Target Share (`w_ark`) | NVIDIA Target Share | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `< 0.50` | Healthy | **100%** (optional auxiliary offload) | 0% | Fully prefer the stronger Ark API |
| `0.50 – 0.80` | Gentle Conservation | **90% -> 40%** linear interpolation | 10% -> 60% | Smoothly blend NVIDIA calls to stretch Ark quota |
| `0.80 – 0.92` | Tight Protection | **40% -> 15%** linear interpolation | 60% -> 85% | Reserve Ark for high-value steps; NVIDIA handles bulk |
| `>= 0.92` | Exhausted Guard | **0%** | 100% | Preserve final safety buffer until window resets |

> **Smooth Weighted Round-Robin (Deficit Counter):** Rather than pure random coin flips, a deterministic Smooth WRR / deficit counter distributes requests evenly (e.g., a 70/30 split cleanly interleaves 7 Ark and 3 NVIDIA calls per 10 requests without clumping).

#### Step 3: Task-Importance Tiering & Read-Only Offloading
Within the overall blend ratio, direct scarce primary quota to the requests that benefit most while avoiding cross-model ping-ponging inside multi-step coding loops:
- **`TaskTier::ReadOnly`** (`QUOTA_ROUTER_READONLY_OFFLOAD_PRESSURE`, default `0.00`): Classified by `TaskTier::from_request(messages, tools)` when `tools` is non-empty and every tool is read-only (`read_file`, `list_dir`, `grep_search`, `find_by_name`, `view_file`, `view_file_outline`, `view_code_item`, `glob`, `search_files`, `search_web`, `read`). Routes to `Secondary` whenever $P_{\text{primary}} \ge \text{readonly\_offload\_pressure}$ (defaulting to always prefer `Secondary` when healthy and within RPM limits, with automatic fallback to `Primary` on soft/hard RPM limits or cooldown).
- **`TaskTier::Auxiliary`** (`QUOTA_ROUTER_AUXILIARY_OFFLOAD_PRESSURE`, default `0.30`): Lightweight non-tool requests (session naming, compaction/summarization, `complete()` calls). Offloads to `Secondary` once $P_{\text{primary}} \ge \text{auxiliary\_offload\_pressure}$.
- **`TaskTier::MainLoop` (Sticky Complex Loops vs. Smooth WRR)**:
  - **Complex `MainLoop`** (write/`shell` tools enabled and `messages.len() >= 6`): Stays **sticky on `Primary`** (`primary_weight = 1.0`) until `primary_exhausted` (or reactive `429`/cooldown fallback), preventing mid-trajectory model switching between incompatible edits.
  - **Non-complex `MainLoop`**: Follows the smooth weighted blend (`pressure_to_primary_weight`). `QUOTA_ROUTER_MAIN_LOOP_BOOST` (default `0.20`) is retained as a policy configuration field.

**Harness Subtask Tool Scoping:** In `openduck-harness`, `SubtaskSpec` supports `read_only: bool` (default `false`). Synthesized `"Discover the change"` subtasks (`crates/openduck-harness/src/project/task_draft.rs`) set `.with_read_only(true)`, causing `HarnessRuntime::run_session_loop` (`crates/openduck-harness/src/runtime.rs`) to filter `active_tools` to read-only tools so discovery steps automatically route to `Secondary` without prompt heuristics.

#### Step 4: NVIDIA 40 RPM Local Admission Control & Spillback
To strictly respect NVIDIA's 40 requests/minute limit, `QuotaRouterProvider` maintains a `SlidingWindowRateLimiter`:
- **Thresholds**: `rpm_limit = 40`, `soft_rpm = 34` (85% safety margin), `hard_rpm = 38` (2-request burst headroom).
- **Admission flow**:

```mermaid
sequenceDiagram
    participant Caller as QuotaRouterProvider
    participant Policy as QuotaRoutingPolicy
    participant NV as NvidiaRateLimiter (40 RPM)
    participant Ark as Ark Provider
    participant NvApi as NVIDIA Provider

    Caller->>Policy: decide(purpose, ark_snapshot)
    Policy-->>Caller: Recommend NVIDIA (current blend 60/40)
    Caller->>NV: try_acquire()
    alt Requests in last 60s < 34 (soft_rpm)
        NV-->>Caller: Allowed
        Caller->>NvApi: stream()
    else 34 <= Requests < 38 and Ark not exhausted
        NV-->>Caller: SoftLimited -> Spillback
        Caller->>Ark: Spillback to Ark
    else Requests >= 38 and Ark exhausted
        NV-->>Caller: Wait(wait_ms)
        Caller->>Caller: Short bounded sleep then retry NVIDIA
    end
```

- **Reactive 429 circuit breaker**: If any backend returns HTTP `429` (with optional `Retry-After`), it enters a short cooldown (from `Retry-After` or default `15s`), and `ObservedStream` transparently falls back to another healthy backend if no tokens have been emitted yet.

---

## 5. Configuration Design

### 5.1 Declarative Ark Provider Definition
`crates/openduck-providers/src/declarative/definitions/` already includes `nvidia.json`, but not `ark.json`. Phase 2 adds a declarative `ark.json` (OpenAI-compatible engine pointing to the Volcengine Ark inference endpoint with `ARK_API_KEY`).

### 5.2 `quota_router` Configuration Example (`~/.config/openduck/quota_router.yaml`)
```yaml
quota_router:
  mode: auto # auto | pin:<backend_id>
  state_file: ~/.cache/openduck/quota_state.json
  backends:
    - id: ark
      provider: ark
      model: doubao-seed-2.0-code # or your Ark endpoint / model ID
      priority: 100               # higher = stronger capability
      quota_probe:
        type: builtin_ark_coding_plan
        poll_interval_secs: 90
        refresh_every_n_requests: 10
        # AK/SK resolved from secret store / env: VOLC_ACCESSKEY, VOLC_SECRETKEY
      pacing:
        enabled: true
        soft_pressure: 0.50
        tight_pressure: 0.80
        exhaust_pressure: 0.92

    - id: nvidia
      provider: nvidia
      model: z-ai/glm-4.7
      priority: 60
      rate_limit:
        rpm: 40
        soft_rpm: 34
        hard_rpm: 38
      prefer_for_auxiliary: true
```

---

## 6. Observability & CLI / Web Hub Integration

Extend `ProviderRoutingStatus` (`crates/openduck-provider-types/src/base.rs`) with backward-compatible optional fields:
- `quota_summary`: Latest quota summary per backend (e.g., `ark: weekly 13.3% / monthly 6.7%, nvidia: 12/40 rpm`).
- `current_weights`: Current dynamic routing weights (e.g., `{"ark": 0.85, "nvidia": 0.15}`).
- Optional CLI commands: `openduck quota status`, `openduck quota refresh`, and `openduck quota plugins` for inspecting live quotas and debugging custom plugins.
- **Web Hub (`ui/hub`)**: **Settings → Quota Router** (`ui/hub/src/quotaRouterConfig.ts`, `ui/hub/src/components/OpenDuckConfigPanel.tsx`) exposes mode, provider/model selection, probe settings, secondary RPM limits, pressure thresholds (`QUOTA_ROUTER_SOFT_PRESSURE`, `QUOTA_ROUTER_TIGHT_PRESSURE`, `QUOTA_ROUTER_EXHAUST_PRESSURE`), and policy offload/boost thresholds (`QUOTA_ROUTER_READONLY_OFFLOAD_PRESSURE`, `QUOTA_ROUTER_AUXILIARY_OFFLOAD_PRESSURE`, `QUOTA_ROUTER_MAIN_LOOP_BOOST`) with `0`–`1` validation and `en`/`zh` localization.

---

## 7. Phased Implementation Plan

| Phase | Goal | Key Deliverables |
| :--- | :--- | :--- |
| **Phase 1: Quota Core + Ark Probe** | Deliver normalized quota model, background poller, and Ark control-plane probe | `crates/openduck-providers/src/quota/` (`QuotaSnapshot`, `QuotaProbe`, `ArkQuotaProbe`, `QuotaMonitorService`, `SlidingWindowRateLimiter`) + unit tests |
| **Phase 2: `QuotaRouterProvider`** | Deliver Ark + NVIDIA quota-aware blending and 40 RPM admission control | `crates/openduck-providers/src/quota_router/`, `crates/openduck/src/providers/quota_router_def.rs`, `ark.json`, integration tests simulating pressure curves & 40 RPM load |
| **Phase 3: Dynamic Plugin System** | Support hot-pluggable external JSON-over-stdio quota probes | `CommandQuotaProbe`, plugin discovery & allowlisted secret injection, reference Python plugin template |
| **Phase 4: Observability & CLI/Hub** | Surface live quota & routing state to users | Extended `ProviderRoutingStatus`, `openduck quota status` CLI command, Web Hub status indicators |
