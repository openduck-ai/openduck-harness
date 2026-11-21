use crate::quota::probe::{ProbeType, QuotaProbe, QuotaProbeConfig, QuotaProbeError};
use crate::quota::snapshot::QuotaSnapshot;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const MAX_STDOUT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub provider_id: String,
    pub command: Vec<String>,
    #[serde(default = "default_poll_interval_secs")]
    pub poll_interval_secs: u64,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub required_secrets: Vec<String>,
    #[serde(default)]
    pub config: serde_json::Value,
    #[serde(skip)]
    pub working_dir: Option<PathBuf>,
}

fn default_schema_version() -> u32 {
    1
}
fn default_poll_interval_secs() -> u64 {
    120
}
fn default_timeout_secs() -> u64 {
    15
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandProbeConfig {
    #[serde(default)]
    pub id: Option<String>,
    pub command: Vec<String>,
    #[serde(default)]
    pub working_dir: Option<PathBuf>,
    #[serde(default = "default_poll_interval_secs")]
    pub poll_interval_secs: u64,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub required_secrets: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub config: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct CommandQuotaProbe {
    id: String,
    provider_id: String,
    config: CommandProbeConfig,
}

impl CommandQuotaProbe {
    pub fn new(config: QuotaProbeConfig) -> Result<Self, QuotaProbeError> {
        let probe_config: CommandProbeConfig = serde_json::from_value(config.config)
            .map_err(|e| QuotaProbeError::Config(format!("Invalid command probe config: {e}")))?;
        if probe_config.command.is_empty() {
            return Err(QuotaProbeError::Config(
                "Command probe requires a non-empty command array".to_string(),
            ));
        }
        let id = probe_config
            .id
            .clone()
            .unwrap_or_else(|| format!("{}-command-probe", config.provider_id));
        Ok(Self {
            id,
            provider_id: config.provider_id,
            config: probe_config,
        })
    }

    pub fn from_manifest(manifest: PluginManifest) -> Result<Self, QuotaProbeError> {
        if manifest.schema_version != 1 {
            return Err(QuotaProbeError::Config(format!(
                "Unsupported quota plugin schema_version: {}",
                manifest.schema_version
            )));
        }
        if manifest.command.is_empty() {
            return Err(QuotaProbeError::Config(format!(
                "Quota plugin '{}' has empty command",
                manifest.id
            )));
        }
        Ok(Self {
            id: manifest.id,
            provider_id: manifest.provider_id,
            config: CommandProbeConfig {
                id: None,
                command: manifest.command,
                working_dir: manifest.working_dir,
                poll_interval_secs: manifest.poll_interval_secs,
                timeout_secs: manifest.timeout_secs,
                required_secrets: manifest.required_secrets,
                env: HashMap::new(),
                config: manifest.config,
            },
        })
    }

    /// Discover `plugin.json` manifests from `~/.config/openduck/quota_plugins/`
    /// and `<workspace>/.openduck/quota_plugins/` (workspace overrides global by plugin id).
    pub fn discover_plugins(workspace_dir: Option<&Path>) -> Vec<PluginManifest> {
        let mut by_id: HashMap<String, PluginManifest> = HashMap::new();

        if let Some(config_dir) = dirs::config_dir() {
            let global_dir = config_dir.join("openduck").join("quota_plugins");
            Self::load_plugins_from_dir(&global_dir, &mut by_id);
        }

        if let Some(ws) = workspace_dir {
            let ws_dir = ws.join(".openduck").join("quota_plugins");
            Self::load_plugins_from_dir(&ws_dir, &mut by_id);
        }

        by_id.into_values().collect()
    }

    fn load_plugins_from_dir(dir: &Path, out: &mut HashMap<String, PluginManifest>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let plugin_dir = entry.path();
            if !plugin_dir.is_dir() {
                continue;
            }
            let manifest_path = plugin_dir.join("plugin.json");
            if !manifest_path.is_file() {
                continue;
            }
            match std::fs::read_to_string(&manifest_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<PluginManifest>(&raw).ok())
            {
                Some(mut manifest) => {
                    manifest.working_dir = Some(plugin_dir);
                    out.insert(manifest.id.clone(), manifest);
                }
                None => {
                    tracing::warn!("Failed to parse quota plugin manifest: {:?}", manifest_path);
                }
            }
        }
    }
}

#[async_trait]
impl QuotaProbe for CommandQuotaProbe {
    fn id(&self) -> &str {
        &self.id
    }

    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.config.poll_interval_secs.max(5))
    }

    fn probe_type(&self) -> ProbeType {
        ProbeType::Command
    }

    async fn fetch_quota(&self) -> Result<QuotaSnapshot, QuotaProbeError> {
        let program = &self.config.command[0];
        let args = &self.config.command[1..];

        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_clear();

        if let Some(path) = std::env::var_os("PATH") {
            cmd.env("PATH", path);
        }
        if let Some(home) = std::env::var_os("HOME") {
            cmd.env("HOME", home);
        }
        for key in &self.config.required_secrets {
            if let Some(val) = self.config.env.get(key) {
                cmd.env(key, val);
            } else if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        for (key, val) in &self.config.env {
            if !self.config.required_secrets.contains(key) {
                cmd.env(key, val);
            }
        }
        if let Some(dir) = &self.config.working_dir {
            cmd.current_dir(dir);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| QuotaProbeError::Execution(format!("Failed to spawn plugin: {e}")))?;

        let request_json = serde_json::json!({
            "action": "check_quota",
            "provider_id": self.provider_id,
            "config": self.config.config,
        });
        let request_bytes = serde_json::to_vec(&request_json)
            .map_err(|e| QuotaProbeError::Execution(format!("Failed to serialize stdin: {e}")))?;

        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(&request_bytes).await;
            let _ = stdin.shutdown().await;
        }

        let timeout = Duration::from_secs(self.config.timeout_secs.max(1));
        let mut stdout_pipe = child.stdout.take();
        let mut stderr_pipe = child.stderr.take();

        let status = tokio::time::timeout(timeout, child.wait())
            .await
            .map_err(|_| {
                let _ = child.start_kill();
                QuotaProbeError::Timeout("Command quota plugin timed out".to_string())
            })?
            .map_err(|e| QuotaProbeError::Execution(format!("Failed waiting for plugin: {e}")))?;

        let mut stdout_buf = Vec::new();
        if let Some(ref mut out) = stdout_pipe {
            let mut limited = out.take((MAX_STDOUT_BYTES + 1) as u64);
            let _ = limited.read_to_end(&mut stdout_buf).await;
        }
        if stdout_buf.len() > MAX_STDOUT_BYTES {
            return Err(QuotaProbeError::InvalidResponse(
                "Command quota plugin output exceeded 256 KiB limit".to_string(),
            ));
        }

        if !status.success() {
            let mut stderr_buf = Vec::new();
            if let Some(ref mut err) = stderr_pipe {
                let mut limited = err.take(8192);
                let _ = limited.read_to_end(&mut stderr_buf).await;
            }
            return Err(QuotaProbeError::Execution(format!(
                "Plugin exited with {}: {}",
                status,
                String::from_utf8_lossy(&stderr_buf)
            )));
        }

        let mut snapshot: QuotaSnapshot = serde_json::from_slice(&stdout_buf)
            .map_err(|e| QuotaProbeError::InvalidResponse(format!("Invalid plugin JSON: {e}")))?;
        if snapshot.provider_id.is_empty() {
            snapshot.provider_id = self.provider_id.clone();
        }
        Ok(snapshot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::snapshot::QuotaHealth;

    #[tokio::test]
    async fn test_command_probe_executes_and_parses_snapshot() {
        let script = r#"import json, sys; req = json.load(sys.stdin); print(json.dumps({
            "provider_id": req["provider_id"],
            "health": "healthy",
            "windows": [{"name": "credits", "used_ratio": 0.25, "unit": "credits"}],
            "fetched_at": "2026-11-21T00:00:00Z",
            "stale_after_secs": 120,
            "source": "remote_poll"
        }))"#;

        let probe = CommandQuotaProbe::new(QuotaProbeConfig {
            probe_type: ProbeType::Command,
            provider_id: "openrouter".to_string(),
            config: serde_json::json!({
                "command": ["python3", "-c", script],
                "timeout_secs": 5
            }),
        })
        .unwrap();

        let snap = probe.fetch_quota().await.unwrap();
        assert_eq!(snap.provider_id, "openrouter");
        assert_eq!(snap.health, QuotaHealth::Healthy);
        assert_eq!(snap.windows.len(), 1);
        assert!((snap.windows[0].used_ratio - 0.25).abs() < 1e-6);
    }
}
