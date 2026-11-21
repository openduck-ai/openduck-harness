use crate::quota::snapshot::QuotaSnapshot;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;
use std::time::Duration;

pub mod ark;
pub mod command;
pub mod rate_limit;

pub use ark::ArkQuotaProbe;
pub use command::CommandQuotaProbe;
pub use rate_limit::RateLimitProbe;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeType {
    Ark,
    RateLimit,
    Command,
}

impl fmt::Display for ProbeType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProbeType::Ark => write!(f, "ark"),
            ProbeType::RateLimit => write!(f, "rate_limit"),
            ProbeType::Command => write!(f, "command"),
        }
    }
}

impl FromStr for ProbeType {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "ark" | "builtin_ark_coding_plan" | "builtin_ark_agent_plan" => Ok(ProbeType::Ark),
            "rate_limit" | "ratelimit" | "local_rate_limit" => Ok(ProbeType::RateLimit),
            "command" | "plugin" => Ok(ProbeType::Command),
            other => anyhow::bail!("Unknown quota probe type: {other}"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaProbeConfig {
    pub probe_type: ProbeType,
    pub provider_id: String,
    #[serde(default)]
    pub config: serde_json::Value,
}

#[derive(Debug, thiserror::Error)]
pub enum QuotaProbeError {
    #[error("Network error: {0}")]
    Network(String),
    #[error("Authentication error: {0}")]
    Auth(String),
    #[error("Timeout: {0}")]
    Timeout(String),
    #[error("Rate limited: {0}")]
    RateLimited(String),
    #[error("Invalid response: {0}")]
    InvalidResponse(String),
    #[error("Execution error: {0}")]
    Execution(String),
    #[error("Configuration error: {0}")]
    Config(String),
}

#[async_trait]
pub trait QuotaProbe: Send + Sync {
    fn id(&self) -> &str;
    fn provider_id(&self) -> &str;
    fn poll_interval(&self) -> Duration;
    fn probe_type(&self) -> ProbeType;
    async fn fetch_quota(&self) -> Result<QuotaSnapshot, QuotaProbeError>;
}
