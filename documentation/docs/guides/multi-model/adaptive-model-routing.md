---
title: Adaptive Model Routing
description: Automatically route between a regular model and an economy model using off-peak time windows, observed latency, and mid-turn model switching.
sidebar_position: 10
---

# Adaptive Model Routing

OpenDuck's `adaptive` provider (`AdaptiveProvider`) automatically routes LLM requests between two configured candidates—a **regular** model and a lower-cost **economy** model—so you can reduce inference cost during off-peak hours or healthy periods while protecting interactive latency.

It also integrates with `AgentRoutingHandle` to support **live mid-turn model and mode switching** across both the legacy agent loop (`crates/openduck/src/agents/agent.rs`) and the state machine (`OPENDUCK_STATE_MACHINE=1`).

## How It Works

### Routing Modes

The `adaptive` provider supports three modes (`ADAPTIVE_MODE` or model selection):

| Mode | Aliases | Behavior |
| --- | --- | --- |
| `auto` | `adaptive` | Automatically selects between `regular` and `economy` using off-peak windows, observed TTFT latency, and periodic probing. |
| `regular` | `fixed_regular`, `fixed-regular` | Pins all requests to the regular candidate model. |
| `economy` | `fixed_economy`, `fixed-economy` | Pins all requests to the economy candidate model. |

### Time Windows & Latency-Based Switching

In `auto` mode, `AdaptivePolicyState` combines schedule-based defaults with live latency measurements:

1. **Off-peak preference**: During configured off-peak windows (default `01:00-07:00` in `Asia/Shanghai`, supporting midnight-crossing windows such as `23:00-06:00`), `auto` mode prefers the `economy` model when no fresh evidence indicates severe slowdowns or unavailability.
2. **Bidirectional probing**: Whichever candidate is currently primary, approximately `10%` of `MainLoop` requests (with ±`3%` jitter, capped at `1` in-flight probe at a time) are routed to the opposite candidate to keep latency samples fresh without duplicating requests or double-spending tokens.
3. **Bucketed EMA comparison**: Requests are bucketed by input token count (`< 2,000`, `2,000–7,999`, `8,000–31,999`, `>= 32,000`) and tracked using an exponential moving average (`ema_alpha = 0.3`) of Time-to-First-Token (TTFT) and total duration within a sliding stats window (default `15` minutes, up to `30` samples per model).
4. **Hysteresis & cooldowns**:
   - **Switch to `economy`**: requires `economy` TTFT ≤ `1.25x` regular TTFT **and** at most `+2s` absolute difference, confirmed across `2` consecutive evaluations (`ADAPTIVE_CONFIRM_COUNT`), subject to cooldown (`300s`).
   - **Switch to `regular`**: triggers if `economy` TTFT exceeds `1.60x` regular TTFT **and** `+3s` absolute difference, or immediately on severe timeouts (`>= 30s`) / availability errors (pausing `economy` for `300s` before allowing a recovery probe).
5. **Pre-first-token fallback**: If a candidate fails with an eligible transient/availability error or timeout before emitting any valid output tokens, `AdaptiveProvider` can fall back once to the other candidate within the retry budget. Once output has started streaming, it never splices responses from two models.

### Mid-Turn Switching Semantics

`AgentRoutingHandle` binds `(provider, model_config, mode, config_version)` into an immutable `RoutingSnapshot` read at the boundary of each inference request:

- An active response stream finishes on the model that started it.
- In-flight tool calls complete normally and preserve tool call IDs and conversation history.
- The **next** inference request—including follow-up reasoning after tool execution within the same turn—picks up the updated mode or model immediately.
- Observations from an older `config_version` never overwrite decisions for a newer configuration version.

## Configuration

Set the provider to `adaptive` (and model to `auto`, `regular`, or `economy`), then configure the candidate models and policy parameters via `config.yaml`, environment variables, or the **OpenDuck Web Hub** Server Settings UI.

### Required Settings

| Key | Description | Example |
| --- | --- | --- |
| `ADAPTIVE_REGULAR_MODEL` | Regular candidate model (`provider/model` or bare model name when `ADAPTIVE_BASE_PROVIDER` or `ADAPTIVE_REGULAR_PROVIDER` is set). | `ark/deepseek-v4.1-flash` |
| `ADAPTIVE_ECONOMY_MODEL` | Economy candidate model (`provider/model` or bare model name). | `ark/deepseek-v4.1-flash-economy` |

### Optional Policy & Provider Overrides

| Key | Default | Description |
| --- | --- | --- |
| `ADAPTIVE_MODE` | `auto` | Initial routing mode: `auto`, `regular`, or `economy`. |
| `ADAPTIVE_BASE_PROVIDER` | — | Fallback provider name if candidate model specs omit a `provider/` prefix. |
| `ADAPTIVE_REGULAR_PROVIDER` | — | Explicit provider override for `ADAPTIVE_REGULAR_MODEL`. |
| `ADAPTIVE_ECONOMY_PROVIDER` | — | Explicit provider override for `ADAPTIVE_ECONOMY_MODEL`. |
| `ADAPTIVE_TIMEZONE` | `Asia/Shanghai` | Timezone for off-peak evaluation (`Asia/Shanghai`, `UTC`, `Asia/Tokyo`, `America/New_York`, `America/Los_Angeles`, or `+HH:MM` / `-HH:MM`). |
| `ADAPTIVE_OFF_PEAK` | `01:00-07:00` | Comma-separated `HH:MM-HH:MM` off-peak windows (supports crossing midnight). |
| `ADAPTIVE_PROBE_RATIO` | `0.10` | Fraction of `MainLoop` requests sent to the non-primary candidate (`0.0` to `1.0`). |
| `ADAPTIVE_COOLDOWN_SECONDS` | `300` | Minimum cooldown in seconds between latency-driven switches. |
| `ADAPTIVE_STATS_WINDOW_SECONDS` | `900` | Sliding window duration in seconds for latency samples. |
| `ADAPTIVE_MIN_SAMPLES` | `3` | Minimum comparable samples required on each side before switching. |
| `ADAPTIVE_CONFIRM_COUNT` | `2` | Consecutive evaluations meeting switch criteria required before switching. |
| `ADAPTIVE_PAUSE_SECONDS` | `300` | Pause duration in seconds after a severe economy timeout or availability error. |

### Example Configuration

```bash
export OPENDUCK_PROVIDER=adaptive
export OPENDUCK_MODEL=auto
export ADAPTIVE_REGULAR_MODEL="ark/deepseek-v4.1-flash"
export ADAPTIVE_ECONOMY_MODEL="ark/deepseek-v4.1-flash-economy"
export ADAPTIVE_TIMEZONE="Asia/Shanghai"
export ADAPTIVE_OFF_PEAK="01:00-07:00"
export ADAPTIVE_PROBE_RATIO="0.10"
export ADAPTIVE_COOLDOWN_SECONDS="300"
```

## Telemetry & Web Hub Integration

- **Telemetry & Evaluation**: Each request propagates `last_actual_candidate` and `routing_tier` through `ProviderUsage` into `TaskProviderStats` and `EvaluationReport` (`by_model` keyed by `adaptive_tier`), preserving the actual billed model rather than reporting `adaptive`.
- **Web Hub (`ui/hub`)**: Server Settings provides an Adaptive Routing configuration section for editing mode, candidate models, timezone, off-peak windows, probe ratio, and cooldown, and the model picker displays live routing status labels.
