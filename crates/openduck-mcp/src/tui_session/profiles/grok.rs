use anyhow::{anyhow, Result};
use serde_json::Value;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use super::AgentTuiProfile;
use super::{
    detect_approval_modal, detect_common_working_status, detect_composer_idle_prompt,
    detect_quota_limit, switch_via_slash_command, AgentCliKind, TuiPaneState, TuiSessionConfig,
};
use crate::tui_session::backend::MultiplexerBackend;
use crate::tui_session::screen::{is_spinner_activity_line, ScreenSnapshot};
use async_trait::async_trait;

#[derive(Debug, Default, Clone)]
pub struct GrokTuiProfile;

#[async_trait]
impl AgentTuiProfile for GrokTuiProfile {
    fn kind(&self) -> AgentCliKind {
        AgentCliKind::Grok
    }

    fn build_launch_command(&self, config: &TuiSessionConfig) -> Result<Vec<String>> {
        let binary = resolve_grok_bin()?;
        let mut cmd = vec![binary.to_string_lossy().to_string()];

        if config.auto_approve {
            cmd.push("--always-approve".to_string());
        }

        // Keep scrollback natively accessible
        cmd.push("--no-alt-screen".to_string());

        if let Some(ref m) = config.model {
            cmd.push("-m".to_string());
            cmd.push(m.clone());
        }

        if let Some(ref e) = config.effort {
            cmd.push("--reasoning-effort".to_string());
            cmd.push(e.clone());
        }

        if let Some(ref r) = config.resume_id {
            cmd.push("-r".to_string());
            cmd.push(r.clone());
        }

        for arg in &config.extra_args {
            cmd.push(arg.clone());
        }

        Ok(cmd)
    }

    fn classify_screen(&self, screen_text: &str) -> TuiPaneState {
        let snapshot = ScreenSnapshot::new(screen_text.to_string());
        let bottom = snapshot.bottom_non_empty_lines(14);
        if bottom.is_empty() {
            return TuiPaneState::Initializing;
        }

        if let Some(msg) = detect_quota_limit(&bottom) {
            return TuiPaneState::QuotaExceeded { message: msg };
        }
        let full_clean = snapshot.trimmed_clean();
        let full_lines: Vec<&str> = full_clean.lines().collect();
        if let Some(msg) = detect_quota_limit(&full_lines) {
            return TuiPaneState::QuotaExceeded { message: msg };
        }

        if let Some(snippet) = detect_approval_modal(&bottom) {
            return TuiPaneState::WaitingApproval {
                prompt_snippet: snippet,
            };
        }

        if let Some(status) = detect_common_working_status(&bottom) {
            return TuiPaneState::Working {
                status_line: Some(status),
            };
        }

        if let Some(status) = grok_working_status_line(snapshot.trimmed_clean().as_str()) {
            return TuiPaneState::Working {
                status_line: Some(status),
            };
        }

        if detect_composer_idle_prompt(&bottom) {
            return TuiPaneState::IdlePrompt;
        }

        TuiPaneState::Initializing
    }

    fn strip_chrome(&self, captured_scrollback: &str, submitted_prompt: &str) -> String {
        let mut clean_lines = Vec::new();
        let prompt_trimmed = submitted_prompt.trim();

        for line in captured_scrollback.lines() {
            let trimmed = line.trim();

            if trimmed.chars().all(|c| c == '─' || c == '-' || c == '=') && trimmed.len() >= 3 {
                continue;
            }

            if trimmed == ">"
                || trimmed == format!("> {prompt_trimmed}")
                || trimmed == prompt_trimmed
            {
                continue;
            }

            if trimmed.starts_with("Grok Build") || trimmed.contains("esc to interrupt") {
                continue;
            }

            clean_lines.push(line);
        }

        clean_lines.join("\n").trim().to_string()
    }

    fn read_transcript_delta(
        &self,
        cwd: &Path,
        _pid: u32,
        resume_id: Option<&str>,
        since_offset: &mut u64,
    ) -> Option<String> {
        let home = grok_home()?;
        let transcript_path = find_grok_chat_history(&home, cwd, resume_id)?;

        let mut file = File::open(&transcript_path).ok()?;
        let file_len = file.metadata().ok()?.len();

        if file_len <= *since_offset {
            return None;
        }

        file.seek(SeekFrom::Start(*since_offset)).ok()?;
        let mut buffer = String::new();
        file.read_to_string(&mut buffer).ok()?;

        *since_offset = file_len;

        let mut responses = Vec::new();

        for line in buffer.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }

            if let Ok(value) = serde_json::from_str::<Value>(line) {
                let role = value.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "assistant" {
                    if let Some(content) = value.get("content").and_then(Value::as_str) {
                        if !content.trim().is_empty() {
                            responses.push(content.to_string());
                        }
                    }
                }
            }
        }

        if responses.is_empty() {
            None
        } else {
            Some(responses.join("\n\n"))
        }
    }

    fn supports_runtime_model_switch(&self) -> bool {
        true
    }

    async fn switch_runtime_model(
        &self,
        backend: &dyn MultiplexerBackend,
        session_name: &str,
        new_model: &str,
    ) -> Result<String> {
        switch_via_slash_command(backend, session_name, new_model).await
    }
}

fn grok_working_status_line(text: &str) -> Option<String> {
    text.lines().rev().find_map(|line| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return None;
        }
        let lower = trimmed.to_ascii_lowercase();
        if is_spinner_activity_line(trimmed)
            || lower.contains("thinking...")
            || lower.contains("running tool")
            || lower.contains("esc to interrupt")
        {
            Some(trimmed.to_string())
        } else {
            None
        }
    })
}

fn user_home() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn grok_home() -> Option<PathBuf> {
    env::var("GROK_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home().map(|h| h.join(".grok")))
}

fn resolve_grok_bin() -> Result<PathBuf> {
    if let Ok(explicit) = env::var("GROK_COMMAND") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Ok(p);
        }
    }

    if let Ok(p) = which::which("grok") {
        return Ok(p);
    }

    let fallbacks = [
        user_home().map(|h| h.join(".local/bin/grok")),
        user_home().map(|h| h.join(".grok/bin/grok")),
    ];
    for candidate in fallbacks.into_iter().flatten() {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err(anyhow!(
        "Could not find 'grok' binary. Please set GROK_COMMAND or ensure grok is on PATH."
    ))
}

fn find_grok_chat_history(
    grok_home: &Path,
    _cwd: &Path,
    resume_id: Option<&str>,
) -> Option<PathBuf> {
    let sessions_dir = grok_home.join("sessions");
    if !sessions_dir.is_dir() {
        return None;
    }

    if let Some(sid) = resume_id {
        // Look for session_id in any subfolder
        if let Ok(groups) = fs::read_dir(&sessions_dir) {
            for g in groups.flatten() {
                let candidate = g.path().join(sid).join("chat_history.jsonl");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    // Find newest chat_history.jsonl
    let mut newest: Option<(PathBuf, std::time::SystemTime)> = None;
    if let Ok(groups) = fs::read_dir(&sessions_dir) {
        for g in groups.flatten() {
            if let Ok(sess_dirs) = fs::read_dir(g.path()) {
                for s in sess_dirs.flatten() {
                    let candidate = s.path().join("chat_history.jsonl");
                    if candidate.is_file() {
                        if let Ok(mod_time) = candidate.metadata().and_then(|m| m.modified()) {
                            if newest.as_ref().map(|(_, t)| mod_time > *t).unwrap_or(true) {
                                newest = Some((candidate, mod_time));
                            }
                        }
                    }
                }
            }
        }
    }

    newest.map(|(p, _)| p)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct GrokQuotaInfo {
    pub credit_usage_percent: f64,
    pub quota_type: String,
    pub start: Option<String>,
    pub end: Option<String>,
    pub is_exhausted: bool,
}

pub fn read_grok_quota_info() -> Option<GrokQuotaInfo> {
    let home = grok_home()?;
    let log_path = home.join("logs").join("unified.jsonl");
    if !log_path.is_file() {
        return None;
    }
    let file = File::open(log_path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let metadata = reader.get_ref().metadata().ok()?;
    let len = metadata.len();
    if len > 262_144 {
        let _ = reader.seek(SeekFrom::Start(len - 262_144));
    }
    let mut buffer = String::new();
    reader.read_to_string(&mut buffer).ok()?;

    for line in buffer.lines().rev() {
        if line.contains("billing: fetched credits config") {
            if let Ok(val) = serde_json::from_str::<Value>(line) {
                if let Some(config) = val.pointer("/ctx/config") {
                    let usage_pct = config
                        .get("creditUsagePercent")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0);
                    let period = config.get("currentPeriod");
                    let quota_type = period
                        .and_then(|p| p.get("type"))
                        .and_then(Value::as_str)
                        .map(|t| {
                            if t.contains("WEEKLY") {
                                "weekly"
                            } else {
                                "monthly"
                            }
                        })
                        .unwrap_or("weekly")
                        .to_string();
                    let start = period
                        .and_then(|p| p.get("start"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let end = period
                        .and_then(|p| p.get("end"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string);
                    let is_exhausted = usage_pct >= 100.0;
                    return Some(GrokQuotaInfo {
                        credit_usage_percent: usage_pct,
                        quota_type,
                        start,
                        end,
                        is_exhausted,
                    });
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_screen_ignores_wrapped_response_starting_with_working() {
        let profile = GrokTuiProfile;
        let screen = r#"
     ◆ Thought for 18.5s

     {"reply":"Drafted a short task.","draft":{"id":"project-status-check","prompt":"Check the status of the project and report what is
     working, what is failing, and what needs attention. Do not modify the
     repository.","subtasks":[]}}

     Worked for 22s

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰────────────────────────────────────────── Grok 4.7 (high) · always-approve ─╯

  Shift+Tab:mode  │  Ctrl+x:shortcuts                                [unified]
"#;
        assert_eq!(profile.classify_screen(screen), TuiPaneState::IdlePrompt);
    }

    #[test]
    fn classify_screen_detects_active_grok_working_status() {
        let profile = GrokTuiProfile;
        let screen = r#"
  ⠋ Thinking...
  esc to interrupt
"#;
        assert!(matches!(
            profile.classify_screen(screen),
            TuiPaneState::Working { .. }
        ));
    }
}
