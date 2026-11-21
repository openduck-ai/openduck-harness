use crate::errors::ProviderError;
use anyhow::Result;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RateLimitConfig {
    pub rpm_limit: u32,
    pub soft_rpm: u32,
    pub hard_rpm: u32,
    pub window: Duration,
}

impl RateLimitConfig {
    pub fn new(rpm_limit: u32, window: Duration) -> Self {
        let soft_rpm = ((rpm_limit as f64) * 0.85).floor().max(1.0) as u32;
        let hard_rpm = rpm_limit.saturating_sub(2).max(soft_rpm).min(rpm_limit);
        Self {
            rpm_limit,
            soft_rpm,
            hard_rpm,
            window,
        }
    }

    pub fn with_thresholds(rpm_limit: u32, soft_rpm: u32, hard_rpm: u32, window: Duration) -> Self {
        Self {
            rpm_limit,
            soft_rpm: soft_rpm.min(rpm_limit),
            hard_rpm: hard_rpm.min(rpm_limit),
            window,
        }
    }

    pub fn nvidia_default() -> Self {
        Self::with_thresholds(40, 34, 38, Duration::from_secs(60))
    }
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self::nvidia_default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmissionResult {
    Allowed,
    SoftLimited { current: usize, soft_rpm: u32 },
    HardLimited { current: usize, wait_ms: u64 },
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Debug)]
pub struct SlidingWindowRateLimiter {
    config: RateLimitConfig,
    /// Sorted Unix epoch timestamps in milliseconds.
    timestamps_ms: Arc<Mutex<Vec<u64>>>,
    total_requests: AtomicU64,
    rejected_requests: AtomicU64,
}

impl SlidingWindowRateLimiter {
    pub fn new(config: RateLimitConfig) -> Self {
        Self {
            config,
            timestamps_ms: Arc::new(Mutex::new(Vec::new())),
            total_requests: AtomicU64::new(0),
            rejected_requests: AtomicU64::new(0),
        }
    }

    pub fn config(&self) -> RateLimitConfig {
        self.config
    }

    fn window_ms(&self) -> u64 {
        self.config.window.as_millis() as u64
    }

    pub async fn check(&self) -> bool {
        let now = now_unix_ms();
        let cutoff = now.saturating_sub(self.window_ms());
        let mut guard = self.timestamps_ms.lock().await;
        guard.retain(|&ts| ts > cutoff);
        (guard.len() as u32) < self.config.hard_rpm
    }

    /// Three-tier admission control matching the design:
    /// - `< soft_rpm`: Allowed (records timestamp)
    /// - `soft_rpm..hard_rpm`: SoftLimited (caller should spillback to primary if available; does not consume slot)
    /// - `>= hard_rpm`: HardLimited with bounded `wait_ms` until oldest timestamp expires
    pub async fn try_acquire_tiered(&self, allow_soft_burst: bool) -> AdmissionResult {
        let now = now_unix_ms();
        let window_ms = self.window_ms();
        let cutoff = now.saturating_sub(window_ms);

        let mut guard = self.timestamps_ms.lock().await;
        guard.retain(|&ts| ts > cutoff);
        let current = guard.len();

        if (current as u32) >= self.config.hard_rpm {
            self.rejected_requests.fetch_add(1, Ordering::Relaxed);
            let oldest = guard.first().copied().unwrap_or(now);
            let expires_at = oldest.saturating_add(window_ms);
            let wait_ms = expires_at.saturating_sub(now).max(50);
            return AdmissionResult::HardLimited { current, wait_ms };
        }

        if (current as u32) >= self.config.soft_rpm && !allow_soft_burst {
            return AdmissionResult::SoftLimited {
                current,
                soft_rpm: self.config.soft_rpm,
            };
        }

        guard.push(now);
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        AdmissionResult::Allowed
    }

    pub async fn try_acquire(&self) -> Result<(), ProviderError> {
        match self.try_acquire_tiered(true).await {
            AdmissionResult::Allowed => Ok(()),
            AdmissionResult::SoftLimited { .. } => Ok(()),
            AdmissionResult::HardLimited { wait_ms, .. } => Err(ProviderError::RateLimitExceeded {
                retry_delay: Some(Duration::from_millis(wait_ms)),
                details: format!(
                    "Rate limit exceeded: {} requests per {:?}",
                    self.config.hard_rpm, self.config.window
                ),
            }),
        }
    }

    pub async fn current_count(&self) -> usize {
        let now = now_unix_ms();
        let cutoff = now.saturating_sub(self.window_ms());
        let mut guard = self.timestamps_ms.lock().await;
        guard.retain(|&ts| ts > cutoff);
        guard.len()
    }

    pub async fn stats(&self) -> RateLimiterStats {
        let current = self.current_count().await;
        RateLimiterStats {
            current_requests: current,
            total_requests: self.total_requests.load(Ordering::Relaxed),
            rejected_requests: self.rejected_requests.load(Ordering::Relaxed),
            max_requests: self.config.rpm_limit,
            window_seconds: self.config.window.as_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RateLimiterStats {
    pub current_requests: usize,
    pub total_requests: u64,
    pub rejected_requests: u64,
    pub max_requests: u32,
    pub window_seconds: u64,
}

#[derive(Debug)]
pub struct LocalRateLimiter {
    limiter: SlidingWindowRateLimiter,
    persist_path: Option<PathBuf>,
    persist_interval: Duration,
}

impl LocalRateLimiter {
    pub fn new_nvidia(persist_path: Option<PathBuf>) -> Self {
        Self::new(RateLimitConfig::nvidia_default(), persist_path)
    }

    pub fn new(config: RateLimitConfig, persist_path: Option<PathBuf>) -> Self {
        Self {
            limiter: SlidingWindowRateLimiter::new(config),
            persist_path,
            persist_interval: Duration::from_secs(10),
        }
    }

    pub fn config(&self) -> RateLimitConfig {
        self.limiter.config()
    }

    pub async fn try_acquire_tiered(&self, allow_soft_burst: bool) -> AdmissionResult {
        self.limiter.try_acquire_tiered(allow_soft_burst).await
    }

    pub async fn try_acquire(&self) -> Result<(), ProviderError> {
        self.limiter.try_acquire().await
    }

    pub async fn check(&self) -> bool {
        self.limiter.check().await
    }

    pub async fn current_count(&self) -> usize {
        self.limiter.current_count().await
    }

    pub async fn stats(&self) -> RateLimiterStats {
        self.limiter.stats().await
    }

    pub fn start_persistence(&self) {
        if let Some(path) = &self.persist_path {
            let timestamps = self.limiter.timestamps_ms.clone();
            let window_ms = self.limiter.window_ms();
            let path = path.clone();
            let interval = self.persist_interval;

            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(interval);
                loop {
                    ticker.tick().await;
                    if let Err(e) = Self::persist_timestamps(&path, &timestamps, window_ms).await {
                        tracing::warn!("Failed to persist rate limiter timestamps: {e}");
                    }
                }
            });
        }
    }

    pub async fn persist_timestamps(
        path: &Path,
        timestamps: &Arc<Mutex<Vec<u64>>>,
        window_ms: u64,
    ) -> Result<()> {
        let now = now_unix_ms();
        let cutoff = now.saturating_sub(window_ms);

        let ts = {
            let mut guard = timestamps.lock().await;
            guard.retain(|&t| t > cutoff);
            guard.clone()
        };

        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let data = PersistedRateLimitData {
            timestamps: ts,
            saved_at: Utc::now(),
        };
        tokio::fs::write(path, serde_json::to_string(&data)?).await?;
        Ok(())
    }

    pub async fn load_from_disk(&self) -> Result<()> {
        let Some(path) = &self.persist_path else {
            return Ok(());
        };
        if !path.exists() {
            return Ok(());
        }
        let content = tokio::fs::read_to_string(path).await?;
        let data: PersistedRateLimitData = serde_json::from_str(&content)?;

        let now = now_unix_ms();
        let cutoff = now.saturating_sub(self.limiter.window_ms());
        let valid: Vec<u64> = data
            .timestamps
            .into_iter()
            .filter(|&t| t > cutoff && t <= now.saturating_add(1_000))
            .collect();

        let mut guard = self.limiter.timestamps_ms.lock().await;
        *guard = valid;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedRateLimitData {
    timestamps: Vec<u64>,
    saved_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_sliding_window_tiered_admission() {
        let config = RateLimitConfig::with_thresholds(5, 3, 4, Duration::from_secs(60));
        let limiter = SlidingWindowRateLimiter::new(config);

        assert_eq!(
            limiter.try_acquire_tiered(false).await,
            AdmissionResult::Allowed
        );
        assert_eq!(
            limiter.try_acquire_tiered(false).await,
            AdmissionResult::Allowed
        );
        assert_eq!(
            limiter.try_acquire_tiered(false).await,
            AdmissionResult::Allowed
        );

        // 4th request hits soft_rpm=3 when soft burst is disabled
        assert!(matches!(
            limiter.try_acquire_tiered(false).await,
            AdmissionResult::SoftLimited {
                current: 3,
                soft_rpm: 3
            }
        ));

        // With soft burst allowed (e.g. primary exhausted), 4th succeeds up to hard_rpm=4
        assert_eq!(
            limiter.try_acquire_tiered(true).await,
            AdmissionResult::Allowed
        );

        // 5th hits hard_rpm=4
        assert!(matches!(
            limiter.try_acquire_tiered(true).await,
            AdmissionResult::HardLimited { current: 4, .. }
        ));
    }

    #[tokio::test]
    async fn test_local_rate_limiter_persistence() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("ratelimit.json");

        let limiter = LocalRateLimiter::new_nvidia(Some(path.clone()));
        limiter.try_acquire().await.unwrap();
        limiter.try_acquire().await.unwrap();

        LocalRateLimiter::persist_timestamps(&path, &limiter.limiter.timestamps_ms, 60_000)
            .await
            .unwrap();

        let limiter2 = LocalRateLimiter::new_nvidia(Some(path));
        limiter2.load_from_disk().await.unwrap();

        assert_eq!(limiter2.stats().await.current_requests, 2);
    }
}
