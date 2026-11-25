use crate::conversation::message::Message;
use crate::quota::snapshot::{QuotaHealth, QuotaSnapshot, QuotaStateSnapshot, QuotaWindow};
use chrono::{DateTime, Utc};
use rmcp::model::Tool;
use serde::{Deserialize, Serialize};
use std::str::FromStr;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TaskTier {
    #[default]
    MainLoop,
    ReadOnly,
    Auxiliary,
}

pub fn is_readonly_tool_name(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "read_file"
            | "list_dir"
            | "grep_search"
            | "find_by_name"
            | "view_file"
            | "view_file_outline"
            | "view_code_item"
            | "glob"
            | "search_files"
            | "search_web"
            | "read"
    )
}

impl TaskTier {
    pub fn from_messages(messages: &[Message], has_tools: bool) -> (Self, bool) {
        if !has_tools && messages.len() <= 2 {
            let total_chars: usize = messages.iter().map(|m| m.as_concat_text().len()).sum();
            if total_chars < 1500 {
                return (TaskTier::Auxiliary, false);
            }
        }
        let is_complex = has_tools && messages.len() >= 6;
        (TaskTier::MainLoop, is_complex)
    }

    pub fn from_request(messages: &[Message], tools: &[Tool]) -> (Self, bool) {
        if tools.is_empty() {
            return Self::from_messages(messages, false);
        }
        if tools
            .iter()
            .all(|tool| is_readonly_tool_name(tool.name.as_ref()))
        {
            return (TaskTier::ReadOnly, false);
        }
        Self::from_messages(messages, true)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum QuotaRouterMode {
    #[default]
    Auto,
    Pin(String),
}

impl QuotaRouterMode {
    pub fn as_str(&self) -> String {
        match self {
            QuotaRouterMode::Auto => "auto".to_string(),
            QuotaRouterMode::Pin(id) => format!("pin:{id}"),
        }
    }
}

impl FromStr for QuotaRouterMode {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
            return Ok(QuotaRouterMode::Auto);
        }
        if let Some(target) = trimmed.strip_prefix("pin:") {
            let target = target.trim();
            if target.is_empty() {
                anyhow::bail!("pin:<backend_id> requires a non-empty backend id");
            }
            return Ok(QuotaRouterMode::Pin(target.to_string()));
        }
        anyhow::bail!("Invalid quota_router mode '{s}': expected 'auto' or 'pin:<backend_id>'")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaRoutingConfig {
    #[serde(default)]
    pub mode: QuotaRouterMode,
    #[serde(default = "default_soft_pressure")]
    pub soft_pressure: f64,
    #[serde(default = "default_tight_pressure")]
    pub tight_pressure: f64,
    #[serde(default = "default_exhaust_pressure")]
    pub exhaust_pressure: f64,
    #[serde(default = "default_auxiliary_offload_pressure")]
    pub auxiliary_offload_pressure: f64,
    #[serde(default = "default_readonly_offload_pressure")]
    pub readonly_offload_pressure: f64,
    #[serde(default = "default_pacing_enabled")]
    pub pacing_enabled: bool,
    #[serde(default = "default_main_loop_boost")]
    pub main_loop_boost: f64,
    #[serde(default = "default_cooldown_secs")]
    pub cooldown_secs: u64,
    #[serde(default = "default_refresh_every_n_requests")]
    pub refresh_every_n_requests: u32,
}

fn default_soft_pressure() -> f64 {
    0.50
}
fn default_tight_pressure() -> f64 {
    0.80
}
fn default_exhaust_pressure() -> f64 {
    0.92
}
fn default_auxiliary_offload_pressure() -> f64 {
    0.30
}
fn default_readonly_offload_pressure() -> f64 {
    0.0
}
fn default_pacing_enabled() -> bool {
    true
}
fn default_main_loop_boost() -> f64 {
    0.20
}
fn default_cooldown_secs() -> u64 {
    15
}
fn default_refresh_every_n_requests() -> u32 {
    10
}

impl Default for QuotaRoutingConfig {
    fn default() -> Self {
        Self {
            mode: QuotaRouterMode::Auto,
            soft_pressure: default_soft_pressure(),
            tight_pressure: default_tight_pressure(),
            exhaust_pressure: default_exhaust_pressure(),
            auxiliary_offload_pressure: default_auxiliary_offload_pressure(),
            readonly_offload_pressure: default_readonly_offload_pressure(),
            pacing_enabled: default_pacing_enabled(),
            main_loop_boost: default_main_loop_boost(),
            cooldown_secs: default_cooldown_secs(),
            refresh_every_n_requests: default_refresh_every_n_requests(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChosenBackend {
    Primary,
    Secondary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoutingDecision {
    pub primary_weight: f64,
    pub secondary_weight: f64,
    pub primary_pressure: f64,
    pub primary_exhausted: bool,
    pub chosen: ChosenBackend,
    pub reason: String,
}

pub struct QuotaRoutingPolicy {
    config: QuotaRoutingConfig,
    primary_id: String,
    secondary_id: String,
    /// Deficit counter in `[-1.0, 1.0]` for deterministic Smooth WRR.
    deficit: Mutex<f64>,
    last_decision: Mutex<Option<RoutingDecision>>,
}

impl QuotaRoutingPolicy {
    pub fn new(
        config: QuotaRoutingConfig,
        primary_id: impl Into<String>,
        secondary_id: impl Into<String>,
    ) -> Self {
        Self {
            config,
            primary_id: primary_id.into(),
            secondary_id: secondary_id.into(),
            deficit: Mutex::new(0.0),
            last_decision: Mutex::new(None),
        }
    }

    pub fn config(&self) -> &QuotaRoutingConfig {
        &self.config
    }

    pub fn compute_window_pressure(
        window: &QuotaWindow,
        now: DateTime<Utc>,
        pacing_enabled: bool,
    ) -> f64 {
        let abs = window.used_ratio.clamp(0.0, 1.0);
        if !pacing_enabled {
            return abs;
        }
        let (Some(reset_at), Some(window_secs)) = (window.reset_at, window.window_secs) else {
            return abs;
        };
        if window_secs == 0 {
            return abs;
        }
        let remaining_secs = (reset_at - now).num_seconds().max(0) as f64;
        let total_secs = window_secs as f64;
        let elapsed_frac = ((total_secs - remaining_secs) / total_secs).clamp(0.05, 1.0);
        let projected = abs / elapsed_frac;
        if projected > 1.0 {
            let boost = ((projected - 1.0) * 0.25).min(0.20);
            (abs + boost).min(1.0)
        } else {
            abs
        }
    }

    pub fn compute_provider_pressure(
        &self,
        snapshot: Option<&QuotaSnapshot>,
        now: DateTime<Utc>,
    ) -> (f64, bool) {
        let Some(snap) = snapshot else {
            // Unknown / not yet fetched: conservative zero pressure, not exhausted.
            return (0.0, false);
        };
        if snap.is_stale(now) {
            // Stale fallback: conservative moderate weight without blocking inference.
            return (self.config.soft_pressure, false);
        }
        if snap.is_exhausted() {
            return (1.0, true);
        }
        let max_p = snap
            .windows
            .iter()
            .filter(|w| !w.is_expired(now))
            .map(|w| Self::compute_window_pressure(w, now, self.config.pacing_enabled))
            .fold(0.0_f64, f64::max);
        let exhausted =
            snap.health == QuotaHealth::Exhausted || max_p >= self.config.exhaust_pressure;
        (max_p.clamp(0.0, 1.0), exhausted)
    }

    /// Continuous 4-band mapping from pressure in [0.0, 1.0] to primary target share w_primary.
    pub fn pressure_to_primary_weight(&self, pressure: f64) -> f64 {
        let soft = self.config.soft_pressure;
        let tight = self.config.tight_pressure;
        let exhaust = self.config.exhaust_pressure;

        if pressure < soft {
            1.0
        } else if pressure < tight {
            let t = ((pressure - soft) / (tight - soft).max(1e-6)).clamp(0.0, 1.0);
            0.90 - t * (0.90 - 0.40)
        } else if pressure < exhaust {
            let t = ((pressure - tight) / (exhaust - tight).max(1e-6)).clamp(0.0, 1.0);
            0.40 - t * (0.40 - 0.15)
        } else {
            0.0
        }
    }

    pub fn decide(
        &self,
        snapshot: &QuotaStateSnapshot,
        tier: TaskTier,
        is_complex: bool,
    ) -> RoutingDecision {
        self.decide_at(snapshot, tier, is_complex, Utc::now())
    }

    pub fn decide_at(
        &self,
        snapshot: &QuotaStateSnapshot,
        tier: TaskTier,
        is_complex: bool,
        now: DateTime<Utc>,
    ) -> RoutingDecision {
        if let QuotaRouterMode::Pin(ref target) = self.config.mode {
            let chosen = if target == &self.secondary_id || target == "secondary" {
                ChosenBackend::Secondary
            } else {
                ChosenBackend::Primary
            };
            let (pw, sw) = match chosen {
                ChosenBackend::Primary => (1.0, 0.0),
                ChosenBackend::Secondary => (0.0, 1.0),
            };
            let decision = RoutingDecision {
                primary_weight: pw,
                secondary_weight: sw,
                primary_pressure: 0.0,
                primary_exhausted: false,
                chosen,
                reason: format!("Pinned to backend '{target}'"),
            };
            *self.last_decision.lock().expect("policy mutex poisoned") = Some(decision.clone());
            return decision;
        }

        let primary_snap = snapshot.get_provider(&self.primary_id);
        let (pressure, exhausted) = self.compute_provider_pressure(primary_snap, now);

        let mut primary_weight = if exhausted
            || (tier == TaskTier::Auxiliary && pressure >= self.config.auxiliary_offload_pressure)
            || (tier == TaskTier::ReadOnly && pressure >= self.config.readonly_offload_pressure)
        {
            0.0
        } else if tier == TaskTier::MainLoop && is_complex {
            1.0
        } else {
            self.pressure_to_primary_weight(pressure)
        };

        primary_weight = primary_weight.clamp(0.0, 1.0);
        let secondary_weight = 1.0 - primary_weight;

        // Smooth Weighted Round-Robin (deficit counter)
        let chosen = if primary_weight >= 1.0 - 1e-9 {
            ChosenBackend::Primary
        } else if primary_weight <= 1e-9 {
            ChosenBackend::Secondary
        } else {
            let mut def = self.deficit.lock().expect("deficit mutex poisoned");
            *def += primary_weight;
            if *def >= 0.5 {
                *def -= 1.0;
                ChosenBackend::Primary
            } else {
                ChosenBackend::Secondary
            }
        };

        let reason = format!(
            "tier={tier:?} pressure={pressure:.2} weights=({:.0}%/{:.0}%)",
            primary_weight * 100.0,
            secondary_weight * 100.0
        );

        let decision = RoutingDecision {
            primary_weight,
            secondary_weight,
            primary_pressure: pressure,
            primary_exhausted: exhausted,
            chosen,
            reason,
        };
        *self.last_decision.lock().expect("policy mutex poisoned") = Some(decision.clone());
        decision
    }

    pub fn last_decision(&self) -> Option<RoutingDecision> {
        self.last_decision
            .lock()
            .expect("policy mutex poisoned")
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::snapshot::{QuotaSource, QuotaUnit};
    use chrono::Duration as ChronoDuration;

    fn make_ark_snapshot(
        used_ratio: f64,
        reset_in_secs: Option<i64>,
        window_secs: Option<u64>,
    ) -> QuotaStateSnapshot {
        let now = Utc::now();
        let mut state = QuotaStateSnapshot::new();
        state.upsert_provider(QuotaSnapshot {
            provider_id: "ark".to_string(),
            plan_status: Some("Running".to_string()),
            health: if used_ratio >= 0.92 {
                QuotaHealth::Exhausted
            } else if used_ratio >= 0.50 {
                QuotaHealth::Tight
            } else {
                QuotaHealth::Healthy
            },
            windows: vec![QuotaWindow {
                name: "weekly".to_string(),
                used_ratio,
                used: Some(used_ratio * 100.0),
                limit: Some(100.0),
                unit: QuotaUnit::Percent,
                reset_at: reset_in_secs.map(|s| now + ChronoDuration::seconds(s)),
                window_secs,
            }],
            fetched_at: now,
            stale_after_secs: 600,
            source: QuotaSource::RemotePoll,
            raw_summary: None,
        });
        state
    }

    #[test]
    fn test_pressure_bands_and_swrr_distribution() {
        let policy = QuotaRoutingPolicy::new(QuotaRoutingConfig::default(), "ark", "nvidia");

        // Healthy (<0.50) -> 100% Primary
        let snap_low = make_ark_snapshot(0.20, None, None);
        let d = policy.decide(&snap_low, TaskTier::MainLoop, false);
        assert_eq!(d.chosen, ChosenBackend::Primary);
        assert!((d.primary_weight - 1.0).abs() < 1e-6);

        // Gentle conservation (0.65 is midpoint of 0.50..0.80 -> 0.65 primary_weight)
        let snap_mid = make_ark_snapshot(0.65, None, None);
        let mut primary_count = 0;
        for _ in 0..20 {
            if policy.decide(&snap_mid, TaskTier::MainLoop, false).chosen == ChosenBackend::Primary
            {
                primary_count += 1;
            }
        }
        assert!(
            (12..=14).contains(&primary_count),
            "expected ~13/20, got {primary_count}"
        );

        // Exhausted (>=0.92) -> 0% Primary
        let snap_high = make_ark_snapshot(0.95, None, None);
        let d_high = policy.decide(&snap_high, TaskTier::MainLoop, false);
        assert_eq!(d_high.chosen, ChosenBackend::Secondary);
        assert!(d_high.primary_exhausted);
    }

    #[test]
    fn test_auxiliary_offloads_early() {
        let policy = QuotaRoutingPolicy::new(QuotaRoutingConfig::default(), "ark", "nvidia");
        let snap = make_ark_snapshot(0.35, None, None);
        let d = policy.decide(&snap, TaskTier::Auxiliary, false);
        assert_eq!(d.chosen, ChosenBackend::Secondary);
    }

    #[test]
    fn test_pacing_boost_when_burning_fast() {
        let policy = QuotaRoutingPolicy::new(QuotaRoutingConfig::default(), "ark", "nvidia");
        // 40% used when only 10% of weekly window has elapsed (604800 * 0.9 remaining)
        let snap = make_ark_snapshot(0.40, Some((604_800.0 * 0.9) as i64), Some(604_800));
        let d = policy.decide(&snap, TaskTier::MainLoop, false);
        assert!(
            d.primary_pressure > 0.50,
            "expected pacing boost, got {}",
            d.primary_pressure
        );
    }

    #[test]
    fn test_readonly_offloads_and_complex_mainloop_stays_sticky() {
        let policy = QuotaRoutingPolicy::new(QuotaRoutingConfig::default(), "ark", "nvidia");
        let snap_low = make_ark_snapshot(0.10, None, None);
        let d_ro = policy.decide(&snap_low, TaskTier::ReadOnly, false);
        assert_eq!(d_ro.chosen, ChosenBackend::Secondary);

        let snap_tight = make_ark_snapshot(0.85, None, None);
        for _ in 0..10 {
            let d_main = policy.decide(&snap_tight, TaskTier::MainLoop, true);
            assert_eq!(d_main.chosen, ChosenBackend::Primary);
        }

        let snap_exhausted = make_ark_snapshot(0.95, None, None);
        let d_exh = policy.decide(&snap_exhausted, TaskTier::MainLoop, true);
        assert_eq!(d_exh.chosen, ChosenBackend::Secondary);
    }

    #[test]
    fn test_task_tier_from_request_readonly_detection() {
        let readonly_tools = vec![
            Tool::new("read_file", "read", serde_json::Map::new()),
            Tool::new("grep_search", "grep", serde_json::Map::new()),
        ];
        assert_eq!(
            TaskTier::from_request(&[], &readonly_tools),
            (TaskTier::ReadOnly, false)
        );

        let write_tools = vec![
            Tool::new("read_file", "read", serde_json::Map::new()),
            Tool::new("shell", "shell", serde_json::Map::new()),
        ];
        let msgs = vec![
            Message::user().with_text("1"),
            Message::assistant().with_text("2"),
            Message::user().with_text("3"),
            Message::assistant().with_text("4"),
            Message::user().with_text("5"),
            Message::assistant().with_text("6"),
        ];
        assert_eq!(
            TaskTier::from_request(&msgs, &write_tools),
            (TaskTier::MainLoop, true)
        );
    }
}
