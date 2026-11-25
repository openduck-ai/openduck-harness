use crate::adaptive::observer::{
    is_fallback_eligible, AttemptState, FallbackStreamFn, ObservationRecorder, ObservedStream,
};
use crate::adaptive::policy::{CandidateKind, RequestOutcome, RequestPurpose};
use crate::adaptive::CandidateTarget;
use crate::base::{collect_stream, MessageStream, Provider, ProviderRoutingStatus};
use crate::conversation::message::Message;
use crate::conversation::token_usage::ProviderUsage;
use crate::errors::ProviderError;
use crate::model::ModelConfig;
use crate::quota::limiter::{AdmissionResult, LocalRateLimiter};
use crate::quota::monitor::QuotaMonitorService;
use crate::quota::store::QuotaStateStore;
use crate::quota_router::policy::{
    ChosenBackend, QuotaRoutingConfig, QuotaRoutingPolicy, TaskTier,
};
use crate::retry::{retry_operation, RetryConfig};
use crate::thinking::ThinkingEffortSupport;
use async_trait::async_trait;
use futures::future::BoxFuture;
use rmcp::model::Tool;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct CooldownState {
    primary_until: Option<Instant>,
    secondary_until: Option<Instant>,
}

pub struct QuotaRouterProvider {
    primary_id: String,
    secondary_id: String,
    primary: CandidateTarget,
    secondary: CandidateTarget,
    policy: Arc<QuotaRoutingPolicy>,
    rate_limiter: Arc<LocalRateLimiter>,
    store: Arc<QuotaStateStore>,
    monitor: Option<Arc<QuotaMonitorService>>,
    cooldowns: Arc<Mutex<CooldownState>>,
    primary_requests_since_refresh: AtomicU32,
    last_actual_model: Arc<Mutex<Option<String>>>,
    last_actual_candidate: Arc<Mutex<Option<String>>>,
}

impl QuotaRouterProvider {
    pub fn builder() -> QuotaRouterProviderBuilder {
        QuotaRouterProviderBuilder::default()
    }

    fn is_in_cooldown(&self, backend: ChosenBackend) -> bool {
        let now = Instant::now();
        let guard = self.cooldowns.lock().expect("cooldown mutex poisoned");
        let until = match backend {
            ChosenBackend::Primary => guard.primary_until,
            ChosenBackend::Secondary => guard.secondary_until,
        };
        until.is_some_and(|t| now < t)
    }

    fn set_cooldown(&self, backend: ChosenBackend, duration: Duration) {
        let until = Instant::now() + duration;
        let mut guard = self.cooldowns.lock().expect("cooldown mutex poisoned");
        match backend {
            ChosenBackend::Primary => guard.primary_until = Some(until),
            ChosenBackend::Secondary => guard.secondary_until = Some(until),
        }
    }

    fn candidate_for(&self, backend: ChosenBackend) -> &CandidateTarget {
        match backend {
            ChosenBackend::Primary => &self.primary,
            ChosenBackend::Secondary => &self.secondary,
        }
    }

    fn candidate_kind(backend: ChosenBackend) -> CandidateKind {
        match backend {
            ChosenBackend::Primary => CandidateKind::Regular,
            ChosenBackend::Secondary => CandidateKind::Economy,
        }
    }

    fn merge_model_config(
        &self,
        candidate: &CandidateTarget,
        caller_config: &ModelConfig,
    ) -> ModelConfig {
        let mut merged = candidate.model_config.clone();
        if merged.temperature.is_none() {
            merged.temperature = caller_config.temperature;
        }
        if merged.max_tokens.is_none() {
            merged.max_tokens = caller_config.max_tokens;
        }
        if merged.request_headers.is_none() {
            merged.request_headers = caller_config.request_headers.clone();
        }
        if merged.request_params.is_none() {
            merged.request_params = caller_config.request_params.clone();
        }
        merged
    }

    async fn select_backend(
        &self,
        tier: TaskTier,
        is_complex: bool,
    ) -> (ChosenBackend, crate::quota_router::policy::RoutingDecision) {
        let snapshot = self.store.snapshot().await;
        let decision = self.policy.decide(&snapshot, tier, is_complex);
        let mut chosen = decision.chosen;

        if chosen == ChosenBackend::Primary && self.is_in_cooldown(ChosenBackend::Primary) {
            if !self.is_in_cooldown(ChosenBackend::Secondary) {
                chosen = ChosenBackend::Secondary;
            }
        } else if chosen == ChosenBackend::Secondary
            && self.is_in_cooldown(ChosenBackend::Secondary)
            && !self.is_in_cooldown(ChosenBackend::Primary)
            && !decision.primary_exhausted
        {
            chosen = ChosenBackend::Primary;
        }

        if chosen == ChosenBackend::Secondary {
            let allow_soft_burst =
                decision.primary_exhausted || self.is_in_cooldown(ChosenBackend::Primary);
            match self.rate_limiter.try_acquire_tiered(allow_soft_burst).await {
                AdmissionResult::Allowed => {
                    self.store.record_nvidia_request().await;
                }
                AdmissionResult::SoftLimited { .. } => {
                    chosen = ChosenBackend::Primary;
                }
                AdmissionResult::HardLimited { wait_ms, .. } => {
                    if !allow_soft_burst {
                        chosen = ChosenBackend::Primary;
                    } else {
                        let bounded = Duration::from_millis(wait_ms.min(5_000));
                        tokio::time::sleep(bounded).await;
                        let _ = self.rate_limiter.try_acquire_tiered(true).await;
                        self.store.record_nvidia_request().await;
                    }
                }
            }
        }

        (chosen, decision)
    }

    fn maybe_trigger_refresh(&self, backend: ChosenBackend) {
        if backend != ChosenBackend::Primary {
            return;
        }
        let n = self.policy.config().refresh_every_n_requests.max(1);
        let prev = self
            .primary_requests_since_refresh
            .fetch_add(1, Ordering::Relaxed);
        if prev + 1 >= n {
            self.primary_requests_since_refresh
                .store(0, Ordering::Relaxed);
            if let Some(monitor) = &self.monitor {
                monitor.trigger_fast_refresh();
            }
        }
    }

    fn make_recorder(&self) -> ObservationRecorder {
        let cooldowns = Arc::clone(&self.cooldowns);
        let cooldown_secs = self.policy.config().cooldown_secs;
        let monitor = self.monitor.clone();
        let last_model = Arc::clone(&self.last_actual_model);
        let last_candidate = Arc::clone(&self.last_actual_candidate);

        Arc::new(move |obs| {
            let backend = match obs.candidate {
                CandidateKind::Regular => ChosenBackend::Primary,
                CandidateKind::Economy => ChosenBackend::Secondary,
            };
            *last_model.lock().expect("last_model mutex poisoned") = Some(obs.actual_model.clone());
            *last_candidate
                .lock()
                .expect("last_candidate mutex poisoned") = Some(obs.candidate.as_str().to_string());

            if matches!(
                obs.outcome,
                RequestOutcome::AvailabilityError | RequestOutcome::Timeout
            ) {
                let until = Instant::now() + Duration::from_secs(cooldown_secs.max(1));
                let mut guard = cooldowns.lock().expect("cooldown mutex poisoned");
                match backend {
                    ChosenBackend::Primary => guard.primary_until = Some(until),
                    ChosenBackend::Secondary => guard.secondary_until = Some(until),
                }
                if let Some(m) = &monitor {
                    m.trigger_fast_refresh();
                }
            }
        })
    }

    pub async fn stream_with_purpose(
        &self,
        model_config: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
        purpose: RequestPurpose,
    ) -> Result<MessageStream, ProviderError> {
        let (detected_tier, is_complex) = TaskTier::from_request(messages, tools);
        let tier = match purpose {
            RequestPurpose::Auxiliary => TaskTier::Auxiliary,
            RequestPurpose::MainLoop => detected_tier,
        };

        let (chosen, _decision) = self.select_backend(tier, is_complex).await;
        self.maybe_trigger_refresh(chosen);

        let target = self.candidate_for(chosen);
        let merged_cfg = self.merge_model_config(target, model_config);

        let fallback_backend = match chosen {
            ChosenBackend::Primary => ChosenBackend::Secondary,
            ChosenBackend::Secondary => ChosenBackend::Primary,
        };
        let fallback_target = self.candidate_for(fallback_backend).clone();
        let fallback_cfg = self.merge_model_config(&fallback_target, model_config);
        let fb_system = system.to_string();
        let fb_messages = messages.to_vec();
        let fb_tools = tools.to_vec();

        let fallback_fn: FallbackStreamFn = Box::new(move || {
            let fb_model = fallback_cfg.model_name.clone();
            Box::pin(async move {
                let s = fallback_target
                    .provider
                    .stream(&fallback_cfg, &fb_system, &fb_messages, &fb_tools)
                    .await?;
                Ok((s, fb_model))
            }) as BoxFuture<'static, Result<(MessageStream, String), ProviderError>>
        });

        let stream_res = target
            .provider
            .stream(&merged_cfg, system, messages, tools)
            .await;

        let recorder = self.make_recorder();

        match stream_res {
            Ok(stream) => {
                let attempt = AttemptState::new(
                    Self::candidate_kind(chosen),
                    merged_cfg.model_name.clone(),
                    false,
                    purpose,
                    1,
                    1,
                );
                Ok(Box::pin(ObservedStream::new(
                    stream,
                    attempt,
                    Some(fallback_fn),
                    recorder,
                )))
            }
            Err(err) if is_fallback_eligible(&err) => {
                if let ProviderError::RateLimitExceeded { retry_delay, .. } = &err {
                    let cd = retry_delay.unwrap_or_else(|| {
                        Duration::from_secs(self.policy.config().cooldown_secs.max(1))
                    });
                    self.set_cooldown(chosen, cd);
                    if let Some(m) = &self.monitor {
                        m.trigger_fast_refresh();
                    }
                }
                let (fb_stream, fb_model) = fallback_fn().await?;
                let attempt = AttemptState::new(
                    Self::candidate_kind(fallback_backend),
                    fb_model,
                    false,
                    purpose,
                    1,
                    2,
                );
                Ok(Box::pin(ObservedStream::new(
                    fb_stream, attempt, None, recorder,
                )))
            }
            Err(err) => Err(err),
        }
    }
}

#[async_trait]
impl Provider for QuotaRouterProvider {
    fn get_name(&self) -> &str {
        "quota_router"
    }

    fn retry_config(&self) -> RetryConfig {
        let mut cfg = self.primary.provider.retry_config();
        cfg.max_retries = cfg.max_retries.min(1);
        cfg
    }

    async fn fetch_supported_models(&self) -> Result<Vec<String>, ProviderError> {
        Ok(vec![
            "auto".to_string(),
            self.primary.model_config.model_name.clone(),
            self.secondary.model_config.model_name.clone(),
        ])
    }

    async fn get_context_limit(&self, _model_config: &ModelConfig) -> Result<usize, ProviderError> {
        let p_limit = self
            .primary
            .provider
            .get_context_limit(&self.primary.model_config)
            .await
            .unwrap_or_else(|_| self.primary.model_config.context_limit());
        let s_limit = self
            .secondary
            .provider
            .get_context_limit(&self.secondary.model_config)
            .await
            .unwrap_or_else(|_| self.secondary.model_config.context_limit());
        Ok(p_limit.min(s_limit))
    }

    fn manages_own_context(&self) -> bool {
        self.primary.provider.manages_own_context() || self.secondary.provider.manages_own_context()
    }

    fn thinking_effort_support(&self) -> ThinkingEffortSupport {
        match (
            self.primary.provider.thinking_effort_support(),
            self.secondary.provider.thinking_effort_support(),
        ) {
            (ThinkingEffortSupport::Unspecified, other)
            | (other, ThinkingEffortSupport::Unspecified) => other,
            (a, b) if a == b => a,
            _ => ThinkingEffortSupport::Unsupported,
        }
    }

    async fn stream(
        &self,
        model_config: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> Result<MessageStream, ProviderError> {
        self.stream_with_purpose(
            model_config,
            system,
            messages,
            tools,
            RequestPurpose::MainLoop,
        )
        .await
    }

    async fn complete(
        &self,
        model_config: &ModelConfig,
        system: &str,
        messages: &[Message],
        tools: &[Tool],
    ) -> Result<(Message, ProviderUsage), ProviderError> {
        retry_operation(&self.retry_config(), || async {
            let stream = self
                .stream_with_purpose(
                    model_config,
                    system,
                    messages,
                    tools,
                    RequestPurpose::Auxiliary,
                )
                .await?;
            collect_stream(stream).await
        })
        .await
    }

    fn routing_status(&self) -> Option<ProviderRoutingStatus> {
        let last_decision = self.policy.last_decision();
        let (primary_w, secondary_w, reason) = match &last_decision {
            Some(d) => (d.primary_weight, d.secondary_weight, d.reason.clone()),
            None => (1.0, 0.0, "quota_router initialized".to_string()),
        };

        let mut weights = HashMap::new();
        weights.insert(self.primary_id.clone(), primary_w);
        weights.insert(self.secondary_id.clone(), secondary_w);

        let last_model = self
            .last_actual_model
            .lock()
            .expect("last_model mutex poisoned")
            .clone();
        let last_candidate = self
            .last_actual_candidate
            .lock()
            .expect("last_candidate mutex poisoned")
            .clone();

        Some(ProviderRoutingStatus {
            mode: self.policy.config().mode.as_str(),
            primary_model: self.primary.model_config.model_name.clone(),
            last_actual_model: last_model,
            last_actual_candidate: last_candidate,
            last_is_probe: false,
            last_switch_reason: reason,
            config_version: 1,
            regular_model: Some(self.primary.model_config.model_name.clone()),
            economy_model: Some(self.secondary.model_config.model_name.clone()),
            quota_summary: last_decision.as_ref().map(|d| {
                format!(
                    "{}: {:.0}% pressure",
                    self.primary_id,
                    d.primary_pressure * 100.0
                )
            }),
            current_weights: Some(weights),
        })
    }
}

#[derive(Default)]
pub struct QuotaRouterProviderBuilder {
    primary_id: Option<String>,
    secondary_id: Option<String>,
    primary: Option<CandidateTarget>,
    secondary: Option<CandidateTarget>,
    routing_config: Option<QuotaRoutingConfig>,
    rate_limiter: Option<Arc<LocalRateLimiter>>,
    store: Option<Arc<QuotaStateStore>>,
    monitor: Option<Arc<QuotaMonitorService>>,
}

impl QuotaRouterProviderBuilder {
    pub fn primary_id(mut self, id: impl Into<String>) -> Self {
        self.primary_id = Some(id.into());
        self
    }

    pub fn secondary_id(mut self, id: impl Into<String>) -> Self {
        self.secondary_id = Some(id.into());
        self
    }

    pub fn primary_target(mut self, target: CandidateTarget) -> Self {
        self.primary = Some(target);
        self
    }

    pub fn secondary_target(mut self, target: CandidateTarget) -> Self {
        self.secondary = Some(target);
        self
    }

    pub fn routing_config(mut self, config: QuotaRoutingConfig) -> Self {
        self.routing_config = Some(config);
        self
    }

    pub fn rate_limiter(mut self, limiter: Arc<LocalRateLimiter>) -> Self {
        self.rate_limiter = Some(limiter);
        self
    }

    pub fn quota_store(mut self, store: Arc<QuotaStateStore>) -> Self {
        self.store = Some(store);
        self
    }

    pub fn monitor(mut self, monitor: Arc<QuotaMonitorService>) -> Self {
        self.monitor = Some(monitor);
        self
    }

    pub fn build(self) -> anyhow::Result<QuotaRouterProvider> {
        let primary_id = self.primary_id.unwrap_or_else(|| "ark".to_string());
        let secondary_id = self.secondary_id.unwrap_or_else(|| "nvidia".to_string());
        let primary = self
            .primary
            .ok_or_else(|| anyhow::anyhow!("primary target is required"))?;
        let secondary = self
            .secondary
            .ok_or_else(|| anyhow::anyhow!("secondary target is required"))?;
        let routing_config = self.routing_config.unwrap_or_default();
        let rate_limiter = self
            .rate_limiter
            .unwrap_or_else(|| Arc::new(LocalRateLimiter::new_nvidia(None)));
        let store = self
            .store
            .unwrap_or_else(|| Arc::new(QuotaStateStore::new()));

        let policy = Arc::new(QuotaRoutingPolicy::new(
            routing_config,
            primary_id.clone(),
            secondary_id.clone(),
        ));

        Ok(QuotaRouterProvider {
            primary_id,
            secondary_id,
            primary,
            secondary,
            policy,
            rate_limiter,
            store,
            monitor: self.monitor,
            cooldowns: Arc::new(Mutex::new(CooldownState::default())),
            primary_requests_since_refresh: AtomicU32::new(0),
            last_actual_model: Arc::new(Mutex::new(None)),
            last_actual_candidate: Arc::new(Mutex::new(None)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::limiter::RateLimitConfig;
    use crate::quota::snapshot::{QuotaHealth, QuotaSnapshot, QuotaSource, QuotaUnit, QuotaWindow};
    use chrono::Utc;
    use futures::stream;
    use std::sync::atomic::AtomicUsize;

    struct MockBackend {
        name: String,
        model_cfg: ModelConfig,
        calls: AtomicUsize,
        fail_429: bool,
    }

    impl MockBackend {
        fn new(name: &str, model: &str, fail_429: bool) -> Self {
            Self {
                name: name.to_string(),
                model_cfg: ModelConfig::new(model),
                calls: AtomicUsize::new(0),
                fail_429,
            }
        }
    }

    #[async_trait]
    impl Provider for MockBackend {
        fn get_name(&self) -> &str {
            &self.name
        }

        async fn stream(
            &self,
            _model_config: &ModelConfig,
            _system: &str,
            _messages: &[Message],
            _tools: &[Tool],
        ) -> Result<MessageStream, ProviderError> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            if self.fail_429 {
                return Err(ProviderError::RateLimitExceeded {
                    retry_delay: Some(Duration::from_secs(10)),
                    details: "429".to_string(),
                });
            }
            let msg = Message::assistant().with_text(format!("from {}", self.name));
            let usage = ProviderUsage::new(self.model_cfg.model_name.clone(), Default::default());
            Ok(Box::pin(stream::iter(vec![Ok((Some(msg), Some(usage)))])))
        }
    }

    #[tokio::test]
    async fn test_quota_router_429_fallback_and_spillback() {
        let primary_mock = Arc::new(MockBackend::new("ark", "doubao-seed-2.0-code", true));
        let secondary_mock = Arc::new(MockBackend::new("nvidia", "z-ai/glm-4.7", false));

        let store = Arc::new(QuotaStateStore::new());
        store
            .update_quota(QuotaSnapshot {
                provider_id: "ark".to_string(),
                plan_status: Some("Running".to_string()),
                health: QuotaHealth::Healthy,
                windows: vec![QuotaWindow {
                    name: "weekly".to_string(),
                    used_ratio: 0.10,
                    used: Some(10.0),
                    limit: Some(100.0),
                    unit: QuotaUnit::Percent,
                    reset_at: None,
                    window_secs: Some(604_800),
                }],
                fetched_at: Utc::now(),
                stale_after_secs: 600,
                source: QuotaSource::RemotePoll,
                raw_summary: None,
            })
            .await;

        let limiter = Arc::new(LocalRateLimiter::new(
            RateLimitConfig::with_thresholds(40, 34, 38, Duration::from_secs(60)),
            None,
        ));

        let router = QuotaRouterProvider::builder()
            .primary_id("ark")
            .secondary_id("nvidia")
            .primary_target(CandidateTarget {
                provider: primary_mock.clone(),
                model_config: primary_mock.model_cfg.clone(),
            })
            .secondary_target(CandidateTarget {
                provider: secondary_mock.clone(),
                model_config: secondary_mock.model_cfg.clone(),
            })
            .rate_limiter(limiter)
            .quota_store(store)
            .build()
            .unwrap();

        let (msg, _usage) = router
            .complete(&ModelConfig::new("auto"), "", &[], &[])
            .await
            .unwrap();
        assert!(msg.as_concat_text().contains("from nvidia"));
        assert_eq!(primary_mock.calls.load(Ordering::Relaxed), 1);
        assert_eq!(secondary_mock.calls.load(Ordering::Relaxed), 1);
        assert!(router.routing_status().is_some());
    }

    #[tokio::test]
    async fn test_quota_router_prefers_secondary_for_readonly_tools() {
        let primary_mock = Arc::new(MockBackend::new("ark", "doubao-seed-2.0-code", false));
        let secondary_mock = Arc::new(MockBackend::new("nvidia", "nemotron", false));

        let store = Arc::new(QuotaStateStore::new());
        store
            .update_quota(QuotaSnapshot {
                provider_id: "ark".to_string(),
                plan_status: Some("Running".to_string()),
                health: QuotaHealth::Healthy,
                windows: vec![QuotaWindow {
                    name: "weekly".to_string(),
                    used_ratio: 0.10,
                    used: Some(10.0),
                    limit: Some(100.0),
                    unit: QuotaUnit::Percent,
                    reset_at: None,
                    window_secs: Some(604_800),
                }],
                fetched_at: Utc::now(),
                stale_after_secs: 600,
                source: QuotaSource::RemotePoll,
                raw_summary: None,
            })
            .await;

        let limiter = Arc::new(LocalRateLimiter::new(
            RateLimitConfig::with_thresholds(40, 34, 38, Duration::from_secs(60)),
            None,
        ));

        let router = QuotaRouterProvider::builder()
            .primary_id("ark")
            .secondary_id("nvidia")
            .primary_target(CandidateTarget {
                provider: primary_mock.clone(),
                model_config: primary_mock.model_cfg.clone(),
            })
            .secondary_target(CandidateTarget {
                provider: secondary_mock.clone(),
                model_config: secondary_mock.model_cfg.clone(),
            })
            .rate_limiter(limiter)
            .quota_store(store)
            .build()
            .unwrap();

        let readonly_tools = vec![
            Tool::new("read_file", "read", serde_json::Map::new()),
            Tool::new("grep_search", "grep", serde_json::Map::new()),
        ];
        let stream_ro = router
            .stream(&ModelConfig::new("auto"), "", &[], &readonly_tools)
            .await
            .unwrap();
        let (msg_ro, _) = collect_stream(stream_ro).await.unwrap();
        assert!(msg_ro.as_concat_text().contains("from nvidia"));

        let write_tools = vec![
            Tool::new("read_file", "read", serde_json::Map::new()),
            Tool::new("shell", "shell", serde_json::Map::new()),
        ];
        let stream_rw = router
            .stream(&ModelConfig::new("auto"), "", &[], &write_tools)
            .await
            .unwrap();
        let (msg_rw, _) = collect_stream(stream_rw).await.unwrap();
        assert!(msg_rw.as_concat_text().contains("from ark"));
        assert_eq!(secondary_mock.calls.load(Ordering::Relaxed), 1);
        assert_eq!(primary_mock.calls.load(Ordering::Relaxed), 1);
    }
}
