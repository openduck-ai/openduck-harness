use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaHealth {
    Healthy,
    Tight,
    Exhausted,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaUnit {
    Percent,
    Requests,
    Tokens,
    Credits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaSource {
    RemotePoll,
    LocalLimiter,
    ResponseHeader,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaWindow {
    pub name: String,
    pub used_ratio: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    pub unit: QuotaUnit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_secs: Option<u64>,
}

impl QuotaWindow {
    pub fn is_expired(&self, now: DateTime<Utc>) -> bool {
        self.reset_at.is_some_and(|reset| now >= reset)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaSnapshot {
    pub provider_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_status: Option<String>,
    pub health: QuotaHealth,
    pub windows: Vec<QuotaWindow>,
    pub fetched_at: DateTime<Utc>,
    pub stale_after_secs: u64,
    pub source: QuotaSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_summary: Option<String>,
}

impl QuotaSnapshot {
    pub fn is_stale(&self, now: DateTime<Utc>) -> bool {
        let age = (now - self.fetched_at).num_seconds();
        age < 0 || (age as u64) > self.stale_after_secs
    }

    pub fn max_used_ratio(&self) -> f64 {
        self.windows
            .iter()
            .map(|w| w.used_ratio)
            .fold(0.0_f64, f64::max)
    }

    pub fn is_exhausted(&self) -> bool {
        self.health == QuotaHealth::Exhausted
            || self
                .plan_status
                .as_deref()
                .is_some_and(|s| !s.eq_ignore_ascii_case("Running"))
            || self.max_used_ratio() >= 1.0
    }

    pub fn format_summary(&self) -> String {
        if let Some(summary) = &self.raw_summary {
            return summary.clone();
        }
        if self.windows.is_empty() {
            return format!("{}: {:?}", self.provider_id, self.health);
        }
        let parts: Vec<String> = self
            .windows
            .iter()
            .map(|w| match w.unit {
                QuotaUnit::Percent => format!("{} {:.1}%", w.name, w.used_ratio * 100.0),
                QuotaUnit::Requests => {
                    if let (Some(u), Some(l)) = (w.used, w.limit) {
                        format!("{} {}/{}", w.name, u as u64, l as u64)
                    } else {
                        format!("{} {:.1}%", w.name, w.used_ratio * 100.0)
                    }
                }
                _ => format!("{} {:.1}%", w.name, w.used_ratio * 100.0),
            })
            .collect();
        format!("{}: {}", self.provider_id, parts.join(" / "))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct QuotaStateSnapshot {
    pub providers: HashMap<String, QuotaSnapshot>,
    pub timestamp: DateTime<Utc>,
}

impl QuotaStateSnapshot {
    pub fn new() -> Self {
        Self {
            providers: HashMap::new(),
            timestamp: Utc::now(),
        }
    }

    pub fn upsert_provider(&mut self, snapshot: QuotaSnapshot) {
        self.providers
            .insert(snapshot.provider_id.clone(), snapshot);
        self.timestamp = Utc::now();
    }

    pub fn get_provider(&self, provider_id: &str) -> Option<&QuotaSnapshot> {
        self.providers.get(provider_id)
    }

    pub fn any_exhausted(&self) -> bool {
        self.providers.values().any(QuotaSnapshot::is_exhausted)
    }
}
