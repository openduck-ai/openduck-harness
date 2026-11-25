use super::api_client::TlsConfig;
use super::base::{ConfigKey, ProviderDef, ProviderMetadata};
use crate::config::{Config, ExtensionConfig};
use anyhow::Result;
use futures::future::BoxFuture;
use openduck_providers::adaptive::CandidateTarget;
use openduck_providers::quota::{
    LocalRateLimiter, ProbeConfigEntry, ProbeType, QuotaMonitorService, QuotaProbeRegistry,
    QuotaStateStore, RateLimitConfig, StoreConfig,
};
use openduck_providers::quota_router::{
    QuotaRouterMode, QuotaRouterProvider, QuotaRouterProviderBuilder, QuotaRoutingConfig,
};
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

pub const QUOTA_ROUTER_PROVIDER_NAME: &str = "quota_router";
pub const QUOTA_ROUTER_DEFAULT_MODEL: &str = "auto";
pub const QUOTA_ROUTER_KNOWN_MODELS: &[&str] = &["auto", "primary", "secondary"];

pub struct QuotaRouterProviderDef;

impl openduck_providers::base::ProviderDescriptor for QuotaRouterProviderDef {
    fn metadata() -> ProviderMetadata {
        ProviderMetadata::new(
            QUOTA_ROUTER_PROVIDER_NAME,
            "Quota-Aware Router",
            "Routes between a quota-constrained primary provider and a rate-limited secondary provider based on real-time quota pressure",
            QUOTA_ROUTER_DEFAULT_MODEL,
            QUOTA_ROUTER_KNOWN_MODELS.to_vec(),
            "",
            vec![
                ConfigKey::new("QUOTA_ROUTER_PRIMARY_PROVIDER", true, false, Some("ark"), false),
                ConfigKey::new("QUOTA_ROUTER_PRIMARY_MODEL", true, false, Some("doubao-seed-2.0-code"), false),
                ConfigKey::new("QUOTA_ROUTER_SECONDARY_PROVIDER", true, false, Some("nvidia"), false),
                ConfigKey::new("QUOTA_ROUTER_SECONDARY_MODEL", true, false, Some("z-ai/glm-4.7"), false),
                ConfigKey::new("QUOTA_ROUTER_PRIMARY_PROBE_TYPE", false, false, Some("ark"), false),
                ConfigKey::new("QUOTA_ROUTER_PRIMARY_PROBE_ENDPOINT", false, false, None, false),
                ConfigKey::new("QUOTA_ROUTER_SECONDARY_RPM", false, false, Some("40"), false),
                ConfigKey::new("QUOTA_ROUTER_SECONDARY_SOFT_RPM", false, false, Some("34"), false),
                ConfigKey::new("QUOTA_ROUTER_SECONDARY_HARD_RPM", false, false, Some("38"), false),
                ConfigKey::new("QUOTA_ROUTER_SOFT_PRESSURE", false, false, Some("0.50"), false),
                ConfigKey::new("QUOTA_ROUTER_TIGHT_PRESSURE", false, false, Some("0.80"), false),
                ConfigKey::new("QUOTA_ROUTER_EXHAUST_PRESSURE", false, false, Some("0.92"), false),
                ConfigKey::new("QUOTA_ROUTER_MAIN_LOOP_BOOST", false, false, Some("0.20"), false),
                ConfigKey::new(
                    "QUOTA_ROUTER_AUXILIARY_OFFLOAD_PRESSURE",
                    false,
                    false,
                    Some("0.30"),
                    false,
                ),
                ConfigKey::new(
                    "QUOTA_ROUTER_READONLY_OFFLOAD_PRESSURE",
                    false,
                    false,
                    Some("0.00"),
                    false,
                ),
                ConfigKey::new("QUOTA_ROUTER_POLL_INTERVAL_SECONDS", false, false, Some("90"), false),
                ConfigKey::new("QUOTA_ROUTER_STATE_FILE", false, false, None, false),
                ConfigKey::new("QUOTA_ROUTER_MODE", false, false, Some("auto"), false),
            ],
        )
    }
}

async fn build_candidate(
    provider_name: &str,
    model_name: &str,
    extensions: &[ExtensionConfig],
    working_dir: Option<&PathBuf>,
) -> Result<CandidateTarget> {
    if provider_name == QUOTA_ROUTER_PROVIDER_NAME {
        anyhow::bail!("quota_router cannot wrap itself");
    }
    let entry = super::get_from_registry(provider_name).await?;
    let model_config =
        crate::model_config::model_config_from_user_config(provider_name, model_name)?;
    let model_config = entry.normalize_model_config(model_config)?;

    let provider = match working_dir {
        Some(dir) => {
            entry
                .create_with_working_dir(extensions.to_vec(), dir.clone())
                .await?
        }
        None => entry.create(extensions.to_vec()).await?,
    };

    Ok(CandidateTarget {
        provider,
        model_config,
    })
}

fn get_param_or_default(config: &Config, key: &str, default: &str) -> String {
    config
        .get_param::<String>(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

async fn build_quota_router_provider(
    extensions: Vec<ExtensionConfig>,
    working_dir: Option<PathBuf>,
) -> Result<QuotaRouterProvider> {
    let config = Config::global();

    let primary_provider_name =
        get_param_or_default(config, "QUOTA_ROUTER_PRIMARY_PROVIDER", "ark");
    let primary_model =
        get_param_or_default(config, "QUOTA_ROUTER_PRIMARY_MODEL", "doubao-seed-2.0-code");
    let secondary_provider_name =
        get_param_or_default(config, "QUOTA_ROUTER_SECONDARY_PROVIDER", "nvidia");
    let secondary_model =
        get_param_or_default(config, "QUOTA_ROUTER_SECONDARY_MODEL", "z-ai/glm-4.7");

    let primary = build_candidate(
        &primary_provider_name,
        &primary_model,
        &extensions,
        working_dir.as_ref(),
    )
    .await?;
    let secondary = build_candidate(
        &secondary_provider_name,
        &secondary_model,
        &extensions,
        working_dir.as_ref(),
    )
    .await?;

    let mut routing_config = QuotaRoutingConfig::default();
    if let Ok(m) = config.get_param::<String>("QUOTA_ROUTER_MODE") {
        if !m.trim().is_empty() {
            routing_config.mode = QuotaRouterMode::from_str(&m)?;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_SOFT_PRESSURE") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.soft_pressure = p;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_TIGHT_PRESSURE") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.tight_pressure = p;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_EXHAUST_PRESSURE") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.exhaust_pressure = p;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_MAIN_LOOP_BOOST") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.main_loop_boost = p;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_AUXILIARY_OFFLOAD_PRESSURE") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.auxiliary_offload_pressure = p;
        }
    }
    if let Ok(v) = config.get_param::<String>("QUOTA_ROUTER_READONLY_OFFLOAD_PRESSURE") {
        if let Ok(p) = v.trim().parse::<f64>() {
            routing_config.readonly_offload_pressure = p;
        }
    }

    let rpm_limit = get_param_or_default(config, "QUOTA_ROUTER_SECONDARY_RPM", "40")
        .parse::<u32>()
        .unwrap_or(40);
    let soft_rpm = get_param_or_default(config, "QUOTA_ROUTER_SECONDARY_SOFT_RPM", "34")
        .parse::<u32>()
        .unwrap_or(34);
    let hard_rpm = get_param_or_default(config, "QUOTA_ROUTER_SECONDARY_HARD_RPM", "38")
        .parse::<u32>()
        .unwrap_or(38);

    let mut store_cfg = StoreConfig::default();
    if let Ok(path) = config.get_param::<String>("QUOTA_ROUTER_STATE_FILE") {
        if !path.trim().is_empty() {
            store_cfg.cache_path = PathBuf::from(path.trim());
        }
    }
    let store = Arc::new(QuotaStateStore::with_config(store_cfg.clone()));
    let _ = store.load_from_disk().await;
    store.start_persistence().await;

    let rl_persist_path = store_cfg
        .cache_path
        .parent()
        .map(|p| p.join("quota_ratelimit.json"));
    let rate_limiter = Arc::new(LocalRateLimiter::new(
        RateLimitConfig::with_thresholds(rpm_limit, soft_rpm, hard_rpm, Duration::from_secs(60)),
        rl_persist_path,
    ));
    let _ = rate_limiter.load_from_disk().await;
    rate_limiter.start_persistence();

    let registry = Arc::new(QuotaProbeRegistry::new());
    let probe_type_str = get_param_or_default(config, "QUOTA_ROUTER_PRIMARY_PROBE_TYPE", "ark");
    if let Ok(probe_type) = ProbeType::from_str(&probe_type_str) {
        let mut probe_cfg = serde_json::json!({
            "access_key": config.get_secret::<String>("VOLC_ACCESSKEY").unwrap_or_default(),
            "secret_key": config.get_secret::<String>("VOLC_SECRETKEY").unwrap_or_default(),
        });
        if let Ok(endpoint) = config.get_param::<String>("QUOTA_ROUTER_PRIMARY_PROBE_ENDPOINT") {
            if !endpoint.trim().is_empty() {
                probe_cfg["base_url"] = serde_json::Value::String(endpoint);
            }
        }
        let _ = registry
            .register_from_config(ProbeConfigEntry {
                provider_id: primary_provider_name.clone(),
                probe_type,
                config: probe_cfg,
            })
            .await;
    }

    registry
        .discover_and_register_plugins(working_dir.as_deref())
        .await;

    let poll_interval_secs =
        get_param_or_default(config, "QUOTA_ROUTER_POLL_INTERVAL_SECONDS", "90")
            .parse::<u64>()
            .unwrap_or(90);
    let monitor = Arc::new(QuotaMonitorService::new(
        store.clone(),
        registry,
        Duration::from_secs(poll_interval_secs.max(10)),
    ));
    let _ = monitor.start().await;

    QuotaRouterProviderBuilder::default()
        .primary_id(primary_provider_name)
        .secondary_id(secondary_provider_name)
        .primary_target(primary)
        .secondary_target(secondary)
        .routing_config(routing_config)
        .rate_limiter(rate_limiter)
        .quota_store(store)
        .monitor(monitor)
        .build()
}

impl ProviderDef for QuotaRouterProviderDef {
    type Provider = QuotaRouterProvider;

    fn from_env(
        extensions: Vec<ExtensionConfig>,
        _tls_config: Option<TlsConfig>,
    ) -> BoxFuture<'static, Result<QuotaRouterProvider>> {
        Box::pin(async move { build_quota_router_provider(extensions, None).await })
    }

    fn from_env_with_working_dir(
        extensions: Vec<ExtensionConfig>,
        working_dir: PathBuf,
        _tls_config: Option<TlsConfig>,
    ) -> BoxFuture<'static, Result<QuotaRouterProvider>> {
        Box::pin(async move { build_quota_router_provider(extensions, Some(working_dir)).await })
    }
}
