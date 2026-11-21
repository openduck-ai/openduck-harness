# Quota-Aware Provider Routing - Implementation Plan

## Current Code Analysis

### Existing Architecture
1. **Adaptive Provider System** (`crates/openduck-providers/src/adaptive/`):
   - `mod.rs` - `AdaptiveProvider` implementing `Provider` trait, routes between regular/economy based on time windows
   - `policy.rs` - Routing policies, modes (FixedRegular, FixedEconomy, Auto), time-window based routing, weighted blending
   - `observer.rs` - `ObservedStream` for latency/fallback observation, error classification

2. **Provider Trait & Routing Status** (`crates/openduck-provider-types/src/base.rs`):
   - `Provider` trait with `stream()`, `complete()`, `routing_status()` methods
   - `ProviderRoutingStatus` struct with mode, models, switch reason, config_version

3. **Agent Routing** (`crates/openduck/src/agents/routing.rs`):
   - `AgentRoutingHandle` for runtime routing updates
   - Versioned snapshots for lock-free reads

4. **Adaptive Provider Definition** (`crates/openduck/src/providers/adaptive_def.rs`):
   - `AdaptiveProviderDef` with config keys for regular/economy models, timezone, off-peak, probe ratio, cooldown

### Key Differences from Design
- Current: Time-window based routing (off-peak vs peak hours)
- Design: Quota-pressure based routing (real-time quota monitoring + sliding window rate limiter)

## Implementation Steps (Mapped to Design Phases)

### Phase 1: Quota Core + Ark Probe (Priority)
**Target**: `crates/openduck-providers/src/quota/`

1. **QuotaSnapshot** - Normalized quota model (utilization %, RPM remaining, TPM remaining, window reset times)
2. **QuotaProbe trait** - Async probe interface with `probe()` returning `QuotaSnapshot`
3. **ArkQuotaProbe** - Built-in probe for Volcengine Ark (HMAC-SHA256 auth, control-plane API)
4. **RateLimitProbe** - Local RPM/TPM sliding window limiter (NVIDIA 40 RPM)
5. **QuotaStateStore** - RwLock<QuotaSnapshot> + disk persistence (`~/.cache/openduck/quota_state.json`)
6. **QuotaMonitorService** - Background Tokio poller updating store periodically
7. **QuotaProbeRegistry** - Registry for built-in + dynamic probes
8. **Unit tests** for all components

### Phase 2: QuotaRouterProvider (Priority)
**Target**: `crates/openduck-providers/src/quota_router/` + `crates/openduck/src/providers/quota_router_def.rs`

1. **QuotaRoutingPolicy** - Pressure + Weighted Blending + Task Tiering (MainLoop vs Auxiliary)
2. **QuotaRouterProvider** - Implements Provider trait:
   - Reads QuotaSnapshot (microsecond in-memory read)
   - Local SlidingWindowRateLimiter for NVIDIA 40 RPM admission
   - ObservedStream with 429 observer + pre-first-token fallback
   - Blends Ark (primary) + NVIDIA (secondary) smoothly
3. **Configuration** - ark.json, nvidia.json provider configs
4. **Integration tests** - Simulate pressure curves & 40 RPM load

### Phase 3: Dynamic Plugin System
**Target**: `crates/openduck-providers/src/quota/plugin.rs`

1. **CommandQuotaProbe** - JSON-over-stdio executable plugins
2. **Plugin discovery** - `~/.config/openduck/quota_plugins/`
3. **Allowlisted secret injection** - Environment variable allowlist
4. **Reference Python plugin template**

### Phase 4: Observability & CLI/Hub
1. **Extended ProviderRoutingStatus** - Add quota pressure, remaining RPM, active probe
2. **CLI command** - `openduck quota status`
3. **Web Hub indicators** - Real-time quota status display

## Next Steps
1. Start Phase 1 implementation: Create quota module structure
2. Implement core types (QuotaSnapshot, QuotaProbe trait)
3. Build ArkQuotaProbe and RateLimitProbe
4. Create QuotaMonitorService with background polling
5. Add disk persistence for cross-CLI invocation continuity