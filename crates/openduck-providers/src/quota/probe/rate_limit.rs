use crate::quota::limiter::{LocalRateLimiter, RateLimitConfig};
use crate::quota::probe::{ProbeType, QuotaProbe, QuotaProbeConfig, QuotaProbeError};
use crate::quota::snapshot::{QuotaHealth, QuotaSnapshot, QuotaSource, QuotaUnit, QuotaWindow};
use async_trait::async_trait;
use chrono::Utc;
use std::sync::Arc;
use std::time::Duration;

pub struct RateLimitProbe {
    id: String,
    provider_id: String,
    limiter: Arc<LocalRateLimiter>,
    poll_interval: Duration,
}

impl RateLimitProbe {
    pub fn new(config: QuotaProbeConfig) -> Result<Self, QuotaProbeError> {
        let rpm_limit = config
            .config
            .get("rpm_limit")
            .or_else(|| config.config.get("max_requests"))
            .and_then(|v| v.as_u64())
            .unwrap_or(40) as u32;
        let window_secs = config
            .config
            .get("window_seconds")
            .and_then(|v| v.as_u64())
            .unwrap_or(60);

        let rl_config = RateLimitConfig::new(rpm_limit, Duration::from_secs(window_secs));
        let limiter = Arc::new(LocalRateLimiter::new(rl_config, None));
        Ok(Self {
            id: format!("{}-ratelimit-probe", config.provider_id),
            provider_id: config.provider_id,
            limiter,
            poll_interval: Duration::from_secs(15),
        })
    }

    pub fn with_limiter(provider_id: impl Into<String>, limiter: Arc<LocalRateLimiter>) -> Self {
        let provider_id = provider_id.into();
        Self {
            id: format!("{provider_id}-ratelimit-probe"),
            provider_id,
            limiter,
            poll_interval: Duration::from_secs(15),
        }
    }
}

#[async_trait]
impl QuotaProbe for RateLimitProbe {
    fn id(&self) -> &str {
        &self.id
    }

    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn poll_interval(&self) -> Duration {
        self.poll_interval
    }

    fn probe_type(&self) -> ProbeType {
        ProbeType::RateLimit
    }

    async fn fetch_quota(&self) -> Result<QuotaSnapshot, QuotaProbeError> {
        let stats = self.limiter.stats().await;
        let cfg = self.limiter.config();
        let used = stats.current_requests as f64;
        let limit = cfg.rpm_limit.max(1) as f64;
        let used_ratio = used / limit;

        let health = if stats.current_requests as u32 >= cfg.hard_rpm {
            QuotaHealth::Exhausted
        } else if stats.current_requests as u32 >= cfg.soft_rpm {
            QuotaHealth::Tight
        } else {
            QuotaHealth::Healthy
        };

        Ok(QuotaSnapshot {
            provider_id: self.provider_id.clone(),
            plan_status: Some("Running".to_string()),
            health,
            windows: vec![QuotaWindow {
                name: "rpm".to_string(),
                used_ratio,
                used: Some(used),
                limit: Some(limit),
                unit: QuotaUnit::Requests,
                reset_at: None,
                window_secs: Some(cfg.window.as_secs()),
            }],
            fetched_at: Utc::now(),
            stale_after_secs: 120,
            source: QuotaSource::LocalLimiter,
            raw_summary: Some(format!(
                "{}: {}/{} rpm",
                self.provider_id, stats.current_requests, cfg.rpm_limit
            )),
        })
    }
}
