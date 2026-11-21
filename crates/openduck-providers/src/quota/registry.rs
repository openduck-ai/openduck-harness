use crate::quota::probe::{
    ArkQuotaProbe, CommandQuotaProbe, ProbeType, QuotaProbe, QuotaProbeConfig, RateLimitProbe,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeConfigEntry {
    pub provider_id: String,
    pub probe_type: ProbeType,
    #[serde(default)]
    pub config: serde_json::Value,
}

pub struct QuotaProbeRegistry {
    probes: Arc<RwLock<HashMap<String, Arc<dyn QuotaProbe>>>>,
    configs: Arc<RwLock<HashMap<String, ProbeConfigEntry>>>,
}

impl QuotaProbeRegistry {
    pub fn new() -> Self {
        Self {
            probes: Arc::new(RwLock::new(HashMap::new())),
            configs: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn register_from_config(&self, entry: ProbeConfigEntry) -> Result<()> {
        let provider_id = entry.provider_id.clone();
        let probe = self.create_probe(&entry)?;
        self.probes.write().await.insert(provider_id.clone(), probe);
        self.configs
            .write()
            .await
            .insert(provider_id.clone(), entry);
        info!("Registered quota probe for provider: {provider_id}");
        Ok(())
    }

    pub async fn discover_and_register_plugins(&self, workspace_dir: Option<&Path>) -> usize {
        let manifests = CommandQuotaProbe::discover_plugins(workspace_dir);
        let mut count = 0;
        for manifest in manifests {
            let provider_id = manifest.provider_id.clone();
            match CommandQuotaProbe::from_manifest(manifest) {
                Ok(probe) => {
                    self.probes
                        .write()
                        .await
                        .insert(provider_id.clone(), Arc::new(probe));
                    count += 1;
                    info!("Discovered command quota plugin for provider: {provider_id}");
                }
                Err(e) => {
                    tracing::warn!("Skipping invalid quota plugin for {provider_id}: {e}");
                }
            }
        }
        count
    }

    fn create_probe(&self, entry: &ProbeConfigEntry) -> Result<Arc<dyn QuotaProbe>> {
        let config = QuotaProbeConfig {
            probe_type: entry.probe_type,
            provider_id: entry.provider_id.clone(),
            config: entry.config.clone(),
        };

        match entry.probe_type {
            ProbeType::Ark => {
                let probe =
                    ArkQuotaProbe::new(config).context("Failed to create Ark quota probe")?;
                Ok(Arc::new(probe))
            }
            ProbeType::Command => {
                let probe = CommandQuotaProbe::new(config)
                    .context("Failed to create command quota probe")?;
                Ok(Arc::new(probe))
            }
            ProbeType::RateLimit => {
                let probe = RateLimitProbe::new(config)
                    .context("Failed to create rate limit quota probe")?;
                Ok(Arc::new(probe))
            }
        }
    }

    pub async fn register_probe(&self, provider_id: impl Into<String>, probe: Arc<dyn QuotaProbe>) {
        self.probes.write().await.insert(provider_id.into(), probe);
    }

    pub async fn get_probe(&self, provider_id: &str) -> Option<Arc<dyn QuotaProbe>> {
        self.probes.read().await.get(provider_id).cloned()
    }

    pub async fn get_all_probes(&self) -> Vec<(String, Arc<dyn QuotaProbe>)> {
        self.probes
            .read()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    pub async fn get_all_configs(&self) -> Vec<ProbeConfigEntry> {
        self.configs.read().await.values().cloned().collect()
    }

    pub async fn unregister(&self, provider_id: &str) -> bool {
        self.probes.write().await.remove(provider_id).is_some()
    }
}

impl Default for QuotaProbeRegistry {
    fn default() -> Self {
        Self::new()
    }
}
