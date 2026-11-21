use crate::quota::snapshot::{QuotaSnapshot, QuotaStateSnapshot};
use anyhow::Result;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::sync::RwLock;
use tokio::task::JoinHandle;
use tokio::time::interval;

#[derive(Debug, Clone)]
pub struct StoreConfig {
    pub cache_path: PathBuf,
    pub persist_interval: Duration,
    pub max_age: Duration,
}

impl Default for StoreConfig {
    fn default() -> Self {
        let cache_dir = dirs::cache_dir()
            .unwrap_or_else(|| PathBuf::from("/tmp"))
            .join("openduck");
        Self {
            cache_path: cache_dir.join("quota_state.json"),
            persist_interval: Duration::from_secs(30),
            max_age: Duration::from_secs(600),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedQuotaState {
    pub provider_quotas: HashMap<String, QuotaSnapshot>,
    #[serde(default)]
    pub nvidia_timestamps: Vec<u64>,
    pub last_updated: DateTime<Utc>,
}

pub struct QuotaStateStore {
    quotas: Arc<RwLock<HashMap<String, QuotaSnapshot>>>,
    nvidia_timestamps: Arc<RwLock<Vec<u64>>>,
    config: StoreConfig,
    persist_handle: Arc<RwLock<Option<JoinHandle<()>>>>,
}

impl QuotaStateStore {
    pub fn new() -> Self {
        Self::with_config(StoreConfig::default())
    }

    pub fn with_config(config: StoreConfig) -> Self {
        if let Some(parent) = config.cache_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        Self {
            quotas: Arc::new(RwLock::new(HashMap::new())),
            nvidia_timestamps: Arc::new(RwLock::new(Vec::new())),
            config,
            persist_handle: Arc::new(RwLock::new(None)),
        }
    }

    pub async fn start_persistence(&self) {
        let quotas = self.quotas.clone();
        let nvidia_timestamps = self.nvidia_timestamps.clone();
        let cache_path = self.config.cache_path.clone();
        let persist_interval = self.config.persist_interval;

        let handle = tokio::spawn(async move {
            let mut ticker = interval(persist_interval);
            loop {
                ticker.tick().await;
                let state = {
                    let quotas_guard = quotas.read().await;
                    let nvidia_guard = nvidia_timestamps.read().await;
                    PersistedQuotaState {
                        provider_quotas: quotas_guard.clone(),
                        nvidia_timestamps: nvidia_guard.clone(),
                        last_updated: Utc::now(),
                    }
                };
                if let Ok(json) = serde_json::to_string_pretty(&state) {
                    let _ = fs::write(&cache_path, json).await;
                }
            }
        });

        *self.persist_handle.write().await = Some(handle);
    }

    pub async fn stop_persistence(&self) {
        if let Some(handle) = self.persist_handle.write().await.take() {
            handle.abort();
            let _ = self.persist_now().await;
        }
    }

    pub async fn persist_now(&self) -> Result<()> {
        let state = {
            let quotas_guard = self.quotas.read().await;
            let nvidia_guard = self.nvidia_timestamps.read().await;
            PersistedQuotaState {
                provider_quotas: quotas_guard.clone(),
                nvidia_timestamps: nvidia_guard.clone(),
                last_updated: Utc::now(),
            }
        };
        if let Some(parent) = self.config.cache_path.parent() {
            fs::create_dir_all(parent).await?;
        }
        let json = serde_json::to_string_pretty(&state)?;
        fs::write(&self.config.cache_path, json).await?;
        Ok(())
    }

    pub async fn load_from_disk(&self) -> Result<()> {
        if !self.config.cache_path.exists() {
            return Ok(());
        }
        let content = fs::read_to_string(&self.config.cache_path).await?;
        let state: PersistedQuotaState = serde_json::from_str(&content)?;

        *self.quotas.write().await = state.provider_quotas;
        *self.nvidia_timestamps.write().await = state.nvidia_timestamps;
        Ok(())
    }

    pub async fn update_quota(&self, snapshot: QuotaSnapshot) {
        self.quotas
            .write()
            .await
            .insert(snapshot.provider_id.clone(), snapshot);
    }

    pub async fn get_quota(&self, provider_id: &str) -> Option<QuotaSnapshot> {
        self.quotas.read().await.get(provider_id).cloned()
    }

    pub async fn get_all_quotas(&self) -> HashMap<String, QuotaSnapshot> {
        self.quotas.read().await.clone()
    }

    pub async fn snapshot(&self) -> QuotaStateSnapshot {
        QuotaStateSnapshot {
            providers: self.quotas.read().await.clone(),
            timestamp: Utc::now(),
        }
    }

    pub async fn record_nvidia_request(&self) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let cutoff = now.saturating_sub(60_000);
        let mut timestamps = self.nvidia_timestamps.write().await;
        timestamps.push(now);
        timestamps.retain(|&ts| ts > cutoff);
    }

    pub async fn get_nvidia_request_count(&self) -> usize {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let cutoff = now.saturating_sub(60_000);
        self.nvidia_timestamps
            .read()
            .await
            .iter()
            .filter(|&&ts| ts > cutoff)
            .count()
    }

    pub async fn prune_stale(&self) {
        let mut quotas = self.quotas.write().await;
        let now = Utc::now();
        let max_age = self.config.max_age;
        quotas.retain(|_, snap| (now - snap.fetched_at).to_std().unwrap_or_default() < max_age);
    }
}

impl Default for QuotaStateStore {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::snapshot::{QuotaHealth, QuotaSource, QuotaUnit, QuotaWindow};
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_quota_store_persistence() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("quota_state.json");
        let store = QuotaStateStore::with_config(StoreConfig {
            cache_path: path.clone(),
            ..Default::default()
        });

        let snap = QuotaSnapshot {
            provider_id: "ark".to_string(),
            plan_status: Some("Running".to_string()),
            health: QuotaHealth::Healthy,
            windows: vec![QuotaWindow {
                name: "weekly".to_string(),
                used_ratio: 0.25,
                used: Some(25.0),
                limit: Some(100.0),
                unit: QuotaUnit::Percent,
                reset_at: None,
                window_secs: Some(604_800),
            }],
            fetched_at: Utc::now(),
            stale_after_secs: 600,
            source: QuotaSource::RemotePoll,
            raw_summary: None,
        };

        store.update_quota(snap).await;
        store.persist_now().await.unwrap();

        let store2 = QuotaStateStore::with_config(StoreConfig {
            cache_path: path,
            ..Default::default()
        });
        store2.load_from_disk().await.unwrap();

        let retrieved = store2.get_quota("ark").await.unwrap();
        assert_eq!(retrieved.windows.len(), 1);
        assert!((retrieved.windows[0].used_ratio - 0.25).abs() < 1e-6);
    }
}
