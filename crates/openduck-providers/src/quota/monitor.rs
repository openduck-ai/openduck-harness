use crate::quota::probe::QuotaProbe;
use crate::quota::registry::QuotaProbeRegistry;
use crate::quota::snapshot::QuotaStateSnapshot;
use crate::quota::store::QuotaStateStore;
use anyhow::Result;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Notify, RwLock};
use tokio::task::JoinHandle;
use tracing::{info, warn};

const BACKOFF_STEPS_SECS: &[u64] = &[30, 60, 120, 300];
const DEFAULT_MIN_REFRESH_INTERVAL: Duration = Duration::from_secs(15);

pub struct QuotaMonitorService {
    store: Arc<QuotaStateStore>,
    registry: Arc<QuotaProbeRegistry>,
    poll_interval: Duration,
    min_refresh_interval: Duration,
    refresh_notify: Arc<Notify>,
    running: Arc<RwLock<bool>>,
    task_handle: Arc<RwLock<Option<JoinHandle<()>>>>,
}

impl QuotaMonitorService {
    pub fn new(
        store: Arc<QuotaStateStore>,
        registry: Arc<QuotaProbeRegistry>,
        poll_interval: Duration,
    ) -> Self {
        Self {
            store,
            registry,
            poll_interval,
            min_refresh_interval: DEFAULT_MIN_REFRESH_INTERVAL,
            refresh_notify: Arc::new(Notify::new()),
            running: Arc::new(RwLock::new(false)),
            task_handle: Arc::new(RwLock::new(None)),
        }
    }

    pub fn trigger_fast_refresh(&self) {
        self.refresh_notify.notify_one();
    }

    pub async fn start(&self) -> Result<()> {
        let mut running = self.running.write().await;
        if *running {
            return Ok(());
        }
        *running = true;

        let store = self.store.clone();
        let registry = self.registry.clone();
        let poll_interval = self.poll_interval;
        let min_refresh_interval = self.min_refresh_interval;
        let refresh_notify = self.refresh_notify.clone();
        let running_flag = self.running.clone();

        let handle = tokio::spawn(async move {
            Self::poll_loop(
                store,
                registry,
                poll_interval,
                min_refresh_interval,
                refresh_notify,
                running_flag,
            )
            .await;
        });

        *self.task_handle.write().await = Some(handle);
        info!("Quota monitor service started");
        Ok(())
    }

    pub async fn stop(&self) -> Result<()> {
        let mut running = self.running.write().await;
        if !*running {
            return Ok(());
        }
        *running = false;
        self.refresh_notify.notify_waiters();

        if let Some(handle) = self.task_handle.write().await.take() {
            handle.abort();
            let _ = handle.await;
        }
        info!("Quota monitor service stopped");
        Ok(())
    }

    pub async fn refresh_all(&self) -> Result<()> {
        let probes = self.registry.get_all_probes().await;
        for (provider_id, probe) in probes {
            if let Err(e) = Self::poll_single_provider(&self.store, probe.as_ref()).await {
                warn!("Failed to refresh quota for {provider_id}: {e}");
            }
        }
        Ok(())
    }

    pub async fn get_snapshot(&self) -> QuotaStateSnapshot {
        self.store.snapshot().await
    }

    async fn poll_single_provider(store: &QuotaStateStore, probe: &dyn QuotaProbe) -> Result<()> {
        let snapshot = probe.fetch_quota().await?;
        store.update_quota(snapshot).await;
        Ok(())
    }

    async fn poll_loop(
        store: Arc<QuotaStateStore>,
        registry: Arc<QuotaProbeRegistry>,
        poll_interval: Duration,
        min_refresh_interval: Duration,
        refresh_notify: Arc<Notify>,
        running: Arc<RwLock<bool>>,
    ) {
        let mut failure_counts: HashMap<String, usize> = HashMap::new();
        let mut next_allowed_poll: HashMap<String, Instant> = HashMap::new();
        let mut last_fast_refresh = Instant::now() - min_refresh_interval;

        loop {
            if !*running.read().await {
                break;
            }

            let now = Instant::now();
            let probes = registry.get_all_probes().await;
            for (provider_id, probe) in probes {
                if let Some(&allowed_at) = next_allowed_poll.get(&provider_id) {
                    if now < allowed_at {
                        continue;
                    }
                }
                match Self::poll_single_provider(&store, probe.as_ref()).await {
                    Ok(()) => {
                        failure_counts.remove(&provider_id);
                        next_allowed_poll.remove(&provider_id);
                    }
                    Err(e) => {
                        let count = failure_counts.entry(provider_id.clone()).or_insert(0);
                        let idx = (*count).min(BACKOFF_STEPS_SECS.len() - 1);
                        let backoff = Duration::from_secs(BACKOFF_STEPS_SECS[idx]);
                        *count += 1;
                        next_allowed_poll.insert(provider_id.clone(), Instant::now() + backoff);
                        warn!(
                            "Failed to poll quota for {provider_id} (backoff {:?}): {e}",
                            backoff
                        );
                    }
                }
            }

            let jitter_ms = (poll_interval.as_millis() / 10) as u64;
            let sleep_dur = if jitter_ms > 0 {
                let offset = rand::random::<u64>() % jitter_ms;
                poll_interval + Duration::from_millis(offset)
            } else {
                poll_interval
            };

            tokio::select! {
                _ = tokio::time::sleep(sleep_dur) => {}
                _ = refresh_notify.notified() => {
                    let elapsed = last_fast_refresh.elapsed();
                    if elapsed < min_refresh_interval {
                        tokio::time::sleep(min_refresh_interval - elapsed).await;
                    }
                    last_fast_refresh = Instant::now();
                    // Reset backoff on explicit fast refresh
                    next_allowed_poll.clear();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::probe::{ProbeType, QuotaProbeError};
    use crate::quota::snapshot::{QuotaHealth, QuotaSnapshot, QuotaSource};
    use async_trait::async_trait;
    use chrono::Utc;

    struct MockProbe {
        provider_id: String,
        should_fail: bool,
    }

    #[async_trait]
    impl QuotaProbe for MockProbe {
        fn id(&self) -> &str {
            "mock-probe"
        }

        fn provider_id(&self) -> &str {
            &self.provider_id
        }

        fn poll_interval(&self) -> Duration {
            Duration::from_secs(60)
        }

        fn probe_type(&self) -> ProbeType {
            ProbeType::RateLimit
        }

        async fn fetch_quota(&self) -> Result<QuotaSnapshot, QuotaProbeError> {
            if self.should_fail {
                return Err(QuotaProbeError::Execution("mock error".to_string()));
            }
            Ok(QuotaSnapshot {
                provider_id: self.provider_id.clone(),
                plan_status: Some("Running".to_string()),
                health: QuotaHealth::Healthy,
                windows: vec![],
                fetched_at: Utc::now(),
                stale_after_secs: 60,
                source: QuotaSource::LocalLimiter,
                raw_summary: None,
            })
        }
    }

    #[tokio::test]
    async fn test_monitor_service_basic() {
        let store = Arc::new(QuotaStateStore::new());
        let registry = Arc::new(QuotaProbeRegistry::new());
        let monitor =
            QuotaMonitorService::new(store.clone(), registry.clone(), Duration::from_secs(60));

        let probe = Arc::new(MockProbe {
            provider_id: "test_provider".to_string(),
            should_fail: false,
        });
        registry.register_probe("test_provider", probe).await;

        monitor.start().await.unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        monitor.stop().await.unwrap();

        let snapshot = monitor.get_snapshot().await;
        assert!(snapshot.providers.contains_key("test_provider"));
    }
}
