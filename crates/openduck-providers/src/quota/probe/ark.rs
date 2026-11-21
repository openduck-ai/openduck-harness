use crate::quota::probe::{ProbeType, QuotaProbe, QuotaProbeConfig, QuotaProbeError};
use crate::quota::snapshot::{QuotaHealth, QuotaSnapshot, QuotaSource, QuotaUnit, QuotaWindow};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;

const DEFAULT_BASE_URL: &str = "https://ark.cn-beijing.volcengineapi.com";
const DEFAULT_REGION: &str = "cn-beijing";
const DEFAULT_SERVICE: &str = "ark";
const DEFAULT_ACTION: &str = "GetCodingPlanUsage";
const DEFAULT_VERSION: &str = "2024-01-01";
const ALGORITHM: &str = "HMAC-SHA256";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArkProbeConfig {
    #[serde(default = "default_provider_id")]
    pub provider_id: String,
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default = "default_region")]
    pub region: String,
    #[serde(default = "default_service")]
    pub service: String,
    #[serde(default = "default_action")]
    pub action: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub access_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(default = "default_poll_interval_secs")]
    pub poll_interval_secs: u64,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default = "default_stale_after_secs")]
    pub stale_after_secs: u64,
}

fn default_provider_id() -> String {
    "ark".to_string()
}
fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}
fn default_region() -> String {
    DEFAULT_REGION.to_string()
}
fn default_service() -> String {
    DEFAULT_SERVICE.to_string()
}
fn default_action() -> String {
    DEFAULT_ACTION.to_string()
}
fn default_version() -> String {
    DEFAULT_VERSION.to_string()
}
fn default_poll_interval_secs() -> u64 {
    90
}
fn default_timeout_secs() -> u64 {
    15
}
fn default_stale_after_secs() -> u64 {
    600
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ArkApiEnvelope {
    result: Option<ArkPlanResult>,
    response_metadata: Option<ArkResponseMetadata>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ArkResponseMetadata {
    error: Option<ArkApiError>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ArkApiError {
    code: Option<String>,
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ArkPlanResult {
    status: Option<String>,
    #[serde(default)]
    quota_usage: Vec<ArkQuotaUsageItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ArkQuotaUsageItem {
    level: Option<String>,
    name: Option<String>,
    percent: Option<f64>,
    cap: Option<f64>,
    used: Option<f64>,
    quota: Option<f64>,
    reset_timestamp: Option<i64>,
}

pub struct SignedArkRequest {
    pub url: String,
    pub host: String,
    pub x_date: String,
    pub x_content_sha256: String,
    pub authorization: String,
    pub body: Vec<u8>,
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    bytes_to_hex(&digest)
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// RFC 2104 HMAC-SHA256 using `sha2::Sha256`.
fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn build_signed_request(
    config: &ArkProbeConfig,
    now: DateTime<Utc>,
) -> Result<SignedArkRequest, QuotaProbeError> {
    let parsed = reqwest::Url::parse(&config.base_url)
        .map_err(|e| QuotaProbeError::Config(format!("Invalid Ark base_url: {e}")))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| QuotaProbeError::Config("Ark base_url missing host".to_string()))?
        .to_string();
    let host_header = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };

    let body = b"{}".to_vec();
    let x_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short_date = now.format("%Y%m%d").to_string();
    let content_type = "application/json";
    let content_sha = sha256_hex(&body);

    let canonical_query = format!(
        "Action={}&Version={}",
        percent_encode(&config.action),
        percent_encode(&config.version)
    );

    let canonical_headers = format!(
        "content-type:{content_type}\nhost:{host_header}\nx-content-sha256:{content_sha}\nx-date:{x_date}\n"
    );
    let signed_headers = "content-type;host;x-content-sha256;x-date";

    let canonical_request =
        format!("POST\n/\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{content_sha}");

    let credential_scope = format!("{short_date}/{}/{}/request", config.region, config.service);
    let string_to_sign = format!(
        "{ALGORITHM}\n{x_date}\n{credential_scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac_sha256(config.secret_key.as_bytes(), short_date.as_bytes());
    let k_region = hmac_sha256(&k_date, config.region.as_bytes());
    let k_service = hmac_sha256(&k_region, config.service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"request");
    let signature = bytes_to_hex(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "{ALGORITHM} Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        config.access_key
    );

    let base_trimmed = config.base_url.trim_end_matches('/');
    let url = format!("{base_trimmed}/?{canonical_query}");

    Ok(SignedArkRequest {
        url,
        host: host_header,
        x_date,
        x_content_sha256: content_sha,
        authorization,
        body,
    })
}

fn default_window_secs(name: &str) -> Option<u64> {
    match name.to_ascii_lowercase().as_str() {
        "session" | "5h" => Some(18_000),
        "daily" | "day" | "1d" => Some(86_400),
        "weekly" | "week" | "7d" => Some(604_800),
        "monthly" | "month" | "30d" => Some(2_592_000),
        _ => None,
    }
}

pub struct ArkQuotaProbe {
    id: String,
    config: ArkProbeConfig,
    client: Client,
}

impl ArkQuotaProbe {
    pub fn new(config: QuotaProbeConfig) -> Result<Self, QuotaProbeError> {
        let mut probe_config: ArkProbeConfig = if config.config.is_null() {
            serde_json::from_str("{}").map_err(|e| QuotaProbeError::Config(e.to_string()))?
        } else {
            serde_json::from_value(config.config)
                .map_err(|e| QuotaProbeError::Config(format!("Invalid ark probe config: {e}")))?
        };

        if !config.provider_id.is_empty() {
            probe_config.provider_id = config.provider_id;
        }
        if probe_config.access_key.trim().is_empty() {
            if let Ok(ak) = std::env::var("VOLC_ACCESSKEY") {
                probe_config.access_key = ak;
            }
        }
        if probe_config.secret_key.trim().is_empty() {
            if let Ok(sk) = std::env::var("VOLC_SECRETKEY") {
                probe_config.secret_key = sk;
            }
        }

        if probe_config.access_key.trim().is_empty() || probe_config.secret_key.trim().is_empty() {
            return Err(QuotaProbeError::Auth(
                "VOLC_ACCESSKEY and VOLC_SECRETKEY are required for ArkQuotaProbe".to_string(),
            ));
        }

        let client = Client::builder()
            .timeout(Duration::from_secs(probe_config.timeout_secs.max(1)))
            .build()
            .map_err(|e| QuotaProbeError::Network(format!("Failed to build HTTP client: {e}")))?;

        Ok(Self {
            id: format!("{}-quota-probe", probe_config.provider_id),
            config: probe_config,
            client,
        })
    }
}

#[async_trait]
impl QuotaProbe for ArkQuotaProbe {
    fn id(&self) -> &str {
        &self.id
    }

    fn provider_id(&self) -> &str {
        &self.config.provider_id
    }

    fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.config.poll_interval_secs.max(5))
    }

    fn probe_type(&self) -> ProbeType {
        ProbeType::Ark
    }

    async fn fetch_quota(&self) -> Result<QuotaSnapshot, QuotaProbeError> {
        let now = Utc::now();
        let signed = build_signed_request(&self.config, now)?;

        let response = self
            .client
            .post(&signed.url)
            .header("Content-Type", "application/json")
            .header("Host", &signed.host)
            .header("X-Date", &signed.x_date)
            .header("X-Content-Sha256", &signed.x_content_sha256)
            .header("Authorization", &signed.authorization)
            .body(signed.body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    QuotaProbeError::Timeout(format!("Ark quota request timed out: {e}"))
                } else {
                    QuotaProbeError::Network(format!("Ark quota request failed: {e}"))
                }
            })?;

        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(QuotaProbeError::RateLimited(
                "Ark control-plane API returned 429".to_string(),
            ));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            let text = response.text().await.unwrap_or_default();
            return Err(QuotaProbeError::Auth(format!(
                "Ark auth error {status}: {text}"
            )));
        }
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            return Err(QuotaProbeError::Network(format!(
                "Ark API error {status}: {text}"
            )));
        }

        let envelope: ArkApiEnvelope = response
            .json()
            .await
            .map_err(|e| QuotaProbeError::InvalidResponse(format!("JSON parse error: {e}")))?;

        if let Some(err) = envelope.response_metadata.and_then(|m| m.error) {
            return Err(QuotaProbeError::InvalidResponse(format!(
                "Ark API error {}: {}",
                err.code.unwrap_or_default(),
                err.message.unwrap_or_default()
            )));
        }

        let result = envelope.result.ok_or_else(|| {
            QuotaProbeError::InvalidResponse("Ark response missing Result field".to_string())
        })?;

        let plan_status = result.status.clone();
        let mut windows = Vec::with_capacity(result.quota_usage.len());

        for item in result.quota_usage {
            let name = item
                .level
                .or(item.name)
                .unwrap_or_else(|| "unknown".to_string());
            let (used_ratio, unit, used, limit) = if let Some(percent) = item.percent {
                let cap = item.cap.unwrap_or(100.0).max(1.0);
                let ratio = (percent / cap).max(0.0);
                (ratio, QuotaUnit::Percent, Some(percent), Some(cap))
            } else if let (Some(u), Some(q)) = (item.used, item.quota) {
                let ratio = if q > 0.0 { (u / q).max(0.0) } else { 0.0 };
                (ratio, QuotaUnit::Credits, Some(u), Some(q))
            } else {
                (0.0, QuotaUnit::Percent, None, None)
            };

            let reset_at = item
                .reset_timestamp
                .filter(|&ts| ts > 0)
                .and_then(|ts| DateTime::from_timestamp(ts, 0));

            let window_secs = default_window_secs(&name);

            windows.push(QuotaWindow {
                name,
                used_ratio,
                used,
                limit,
                unit,
                reset_at,
                window_secs,
            });
        }

        let max_ratio = windows.iter().map(|w| w.used_ratio).fold(0.0_f64, f64::max);

        let health = if plan_status
            .as_deref()
            .is_some_and(|s| !s.eq_ignore_ascii_case("Running"))
            || max_ratio >= 0.92
        {
            QuotaHealth::Exhausted
        } else if max_ratio >= 0.50 {
            QuotaHealth::Tight
        } else {
            QuotaHealth::Healthy
        };

        let raw_summary = if windows.is_empty() {
            plan_status.as_deref().map(|s| format!("ark: {s}"))
        } else {
            let parts: Vec<String> = windows
                .iter()
                .map(|w| format!("{} {:.1}%", w.name, w.used_ratio * 100.0))
                .collect();
            Some(format!("ark: {}", parts.join(" / ")))
        };

        Ok(QuotaSnapshot {
            provider_id: self.config.provider_id.clone(),
            plan_status,
            health,
            windows,
            fetched_at: now,
            stale_after_secs: self.config.stale_after_secs,
            source: QuotaSource::RemotePoll,
            raw_summary,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use wiremock::matchers::{method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn test_volcengine_v4_signature_format() {
        let fixed_now = Utc.with_ymd_and_hms(2026, 11, 21, 12, 0, 0).unwrap();
        let cfg = ArkProbeConfig {
            provider_id: "ark".to_string(),
            base_url: "https://ark.cn-beijing.volcengineapi.com".to_string(),
            region: "cn-beijing".to_string(),
            service: "ark".to_string(),
            action: "GetCodingPlanUsage".to_string(),
            version: "2024-01-01".to_string(),
            access_key: "AK_TEST".to_string(),
            secret_key: "SK_TEST".to_string(),
            poll_interval_secs: 90,
            timeout_secs: 15,
            stale_after_secs: 600,
        };
        let req = build_signed_request(&cfg, fixed_now).unwrap();

        assert_eq!(
            req.url,
            "https://ark.cn-beijing.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01"
        );
        assert_eq!(req.x_date, "20261121T120000Z");
        assert_eq!(
            req.x_content_sha256,
            "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
        assert!(req
            .authorization
            .starts_with("HMAC-SHA256 Credential=AK_TEST/20261121/cn-beijing/ark/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature="));
    }

    #[tokio::test]
    async fn test_ark_quota_probe_parses_coding_plan_usage() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/"))
            .and(query_param("Action", "GetCodingPlanUsage"))
            .and(query_param("Version", "2024-01-01"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "Result": {
                    "Status": "Running",
                    "QuotaUsage": [
                        { "Level": "session", "Percent": 10.0, "ResetTimestamp": 1800000000 },
                        { "Level": "weekly", "Percent": 55.5, "ResetTimestamp": 1800500000 },
                        { "Level": "monthly", "Percent": 13.33, "ResetTimestamp": 1802000000 }
                    ]
                }
            })))
            .mount(&server)
            .await;

        let probe = ArkQuotaProbe::new(QuotaProbeConfig {
            probe_type: ProbeType::Ark,
            provider_id: "ark".to_string(),
            config: serde_json::json!({
                "base_url": server.uri(),
                "access_key": "AK",
                "secret_key": "SK",
                "timeout_secs": 5
            }),
        })
        .unwrap();

        let snap = probe.fetch_quota().await.unwrap();
        assert_eq!(snap.provider_id, "ark");
        assert_eq!(snap.plan_status.as_deref(), Some("Running"));
        assert_eq!(snap.health, QuotaHealth::Tight);
        assert_eq!(snap.windows.len(), 3);
        assert!((snap.windows[1].used_ratio - 0.555).abs() < 1e-6);
        assert_eq!(snap.windows[1].window_secs, Some(604_800));
    }
}
