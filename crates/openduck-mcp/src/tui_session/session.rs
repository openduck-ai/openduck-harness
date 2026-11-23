use anyhow::{anyhow, Context, Result};
use openduck_harness::types::discover_global_harness_settings;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, RwLock};

use super::backend::{MultiplexerBackend, TmuxBackend};
use super::catalog::AgentModelCatalog;
use super::profiles::{
    is_safe_model_token, profile_for_kind, suggested_approval_keys, AgentCliKind, AgentTuiProfile,
    TuiPaneState, TuiSessionConfig, TuiSessionSummary, TuiTurnResult,
};
use super::screen::{strip_ansi_codes, QuiescenceDetector};
use super::usage::{self, TuiTokenUsage, TuiUsageCursor};

const MAX_SUBMISSION_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_READ_WAIT_SECS: u64 = 30;
const MAX_READ_WAIT_SECS: u64 = 60;
const ESCALATED_READ_WAIT_AFTER: Duration = Duration::from_secs(30);
const STALL_THRESHOLD: Duration = Duration::from_secs(300);

pub struct ToolReadMark {
    state: String,
    screen: String,
    fingerprint: String,
    changed_at: Instant,
}

/// Drops digits, whitespace and spinner glyphs so elapsed-time counters and animations don't look like progress.
fn screen_fingerprint(screen: &str) -> String {
    screen
        .chars()
        .filter(|c| {
            !c.is_ascii_digit() && !c.is_whitespace() && !('\u{2800}'..='\u{28ff}').contains(c)
        })
        .collect()
}

pub struct TuiSessionHandle {
    pub config: TuiSessionConfig,
    pub backend: Arc<dyn MultiplexerBackend>,
    pub profile: Arc<dyn AgentTuiProfile>,
    pub pid: u32,
    pub created_at_unix_secs: u64,
    pub last_activity_unix_secs: AtomicU64,
    pub exited_at_unix_secs: Mutex<Option<u64>>,
    pub transcript_offset: Mutex<u64>,
    pub last_screen: Mutex<String>,
    pub last_state: Mutex<TuiPaneState>,
    pub active_model: Mutex<Option<String>>,
    pub interaction: Mutex<()>,
    pub prompt_operation: Mutex<()>,
    pub last_submission: Mutex<Option<Instant>>,
    pub last_tool_read: Mutex<Option<ToolReadMark>>,
    pub usage_cursor: Mutex<TuiUsageCursor>,
}

impl TuiSessionHandle {
    pub async fn switch_model(&self, new_model: &str) -> Result<String> {
        let _prompt_operation = self
            .prompt_operation
            .try_lock()
            .map_err(|_| self.busy_error())?;
        let _interaction = self.interaction.try_lock().map_err(|_| self.busy_error())?;
        if !self.backend.is_alive(&self.config.session_id).await? {
            let mut exited = self.exited_at_unix_secs.lock().await;
            if exited.is_none() {
                *exited = Some(chrono::Utc::now().timestamp() as u64);
            }
            return Err(anyhow!(
                "Session '{}' is not running",
                self.config.session_id
            ));
        }

        let canonical = canonicalize_runtime_model(self.config.kind, new_model).await?;
        let previous = self.active_model.lock().await.clone();

        if !self.profile.supports_runtime_model_switch() {
            return Err(anyhow!(
                "Live process for agent '{}' does not support runtime model switching without restart",
                self.config.kind
            ));
        }

        let screen = self
            .backend
            .capture_screen(&self.config.session_id, false, Some(100))
            .await?;
        let state = self.profile.classify_screen(&screen);
        *self.last_screen.lock().await = screen;
        *self.last_state.lock().await = state.clone();
        match state {
            TuiPaneState::IdlePrompt => {}
            TuiPaneState::WaitingApproval { prompt_snippet } => {
                return Err(anyhow!(
                    "Session '{}' is waiting for approval ({prompt_snippet}); cannot switch model. Previous model retained{}.",
                    self.config.session_id,
                    previous
                        .as_deref()
                        .map(|m| format!(" ({m})"))
                        .unwrap_or_default()
                ));
            }
            TuiPaneState::Working { status_line } => {
                return Err(anyhow!(
                    "Session '{}' is busy{}; cannot switch model. Previous model retained{}.",
                    self.config.session_id,
                    status_line
                        .as_deref()
                        .map(|s| format!(" ({s})"))
                        .unwrap_or_default(),
                    previous
                        .as_deref()
                        .map(|m| format!(" ({m})"))
                        .unwrap_or_default()
                ));
            }
            other => {
                return Err(anyhow!(
                    "Session '{}' is not idle ({}); cannot switch model. Previous model retained{}.",
                    self.config.session_id,
                    other.label(),
                    previous
                        .as_deref()
                        .map(|m| format!(" ({m})"))
                        .unwrap_or_default()
                ));
            }
        }

        match self
            .profile
            .switch_runtime_model(self.backend.as_ref(), &self.config.session_id, &canonical)
            .await
        {
            Ok(switched) => {
                *self.active_model.lock().await = Some(switched.clone());
                self.last_activity_unix_secs
                    .store(chrono::Utc::now().timestamp() as u64, Ordering::Relaxed);
                Ok(switched)
            }
            Err(err) => Err(err.context(format!(
                "Failed to switch session '{}' to '{canonical}'; previous model retained{}",
                self.config.session_id,
                previous
                    .as_deref()
                    .map(|m| format!(" ({m})"))
                    .unwrap_or_default()
            ))),
        }
    }

    pub async fn active_model(&self) -> Option<String> {
        self.active_model.lock().await.clone()
    }

    async fn prime_usage_cursor(&self) {
        let cwd = self.config.cwd.clone();
        let resume = self.config.resume_id.clone();
        let model = self
            .active_model
            .lock()
            .await
            .clone()
            .or_else(|| self.config.model.clone());
        let kind = self.profile.kind();
        let mut cursor = self.usage_cursor.lock().await;
        usage::prime(kind, &cwd, resume.as_deref(), model.as_deref(), &mut cursor);
    }

    async fn take_usage(&self) -> Vec<TuiTokenUsage> {
        let cwd = self.config.cwd.clone();
        let resume = self.config.resume_id.clone();
        let model = self
            .active_model
            .lock()
            .await
            .clone()
            .or_else(|| self.config.model.clone());
        let kind = self.profile.kind();
        let mut cursor = self.usage_cursor.lock().await;
        usage::pull(kind, &cwd, resume.as_deref(), model.as_deref(), &mut cursor)
    }

    pub async fn settle_startup(&self, timeout: Duration) -> Result<TuiPaneState> {
        let deadline = Instant::now() + timeout;
        let poll_interval = Duration::from_millis(200);
        let mut approved_screen = None;

        while Instant::now() < deadline {
            if !self.backend.is_alive(&self.config.session_id).await? {
                let mut exited = self.exited_at_unix_secs.lock().await;
                if exited.is_none() {
                    *exited = Some(chrono::Utc::now().timestamp() as u64);
                }
                let state = TuiPaneState::Exited { exit_code: None };
                *self.last_state.lock().await = state.clone();
                return Ok(state);
            }

            let screen = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(100))
                .await?;

            let state = self.profile.classify_screen(&screen);
            *self.last_screen.lock().await = screen.clone();
            *self.last_state.lock().await = state.clone();

            match &state {
                TuiPaneState::IdlePrompt => {
                    return Ok(state);
                }
                TuiPaneState::QuotaExceeded { .. } => {
                    return Ok(state);
                }
                TuiPaneState::WaitingApproval { .. } => {
                    if !self.config.auto_approve {
                        return Ok(state);
                    }
                    let clean_screen = strip_ansi_codes(&screen);
                    if approved_screen.as_ref() != Some(&clean_screen) {
                        let keys = suggested_approval_keys(&screen);
                        self.backend
                            .send_keys(&self.config.session_id, &keys)
                            .await?;
                        approved_screen = Some(clean_screen);
                    }
                    tokio::time::sleep(poll_interval).await;
                }
                TuiPaneState::Exited { .. } => {
                    return Ok(state);
                }
                TuiPaneState::Working { .. } | TuiPaneState::Initializing => {
                    approved_screen = None;
                    tokio::time::sleep(poll_interval).await;
                }
            }
        }

        let final_state = self.last_state.lock().await.clone();
        Ok(final_state)
    }

    pub async fn send_prompt(
        &self,
        prompt: &str,
        wait: bool,
        timeout: Duration,
    ) -> Result<TuiTurnResult> {
        let start_time = Instant::now();
        let _prompt_operation = self
            .prompt_operation
            .try_lock()
            .map_err(|_| self.busy_error())?;
        let interaction = self.interaction.try_lock().map_err(|_| self.busy_error())?;
        if self.config.kind == AgentCliKind::Agy && prompt.trim().is_empty() {
            return Err(anyhow!("agy prompt must not be empty"));
        }
        let mut submission_attempted = false;
        let submission = tokio::time::timeout(MAX_SUBMISSION_TIMEOUT, async {
            if !self.backend.is_alive(&self.config.session_id).await? {
                *self.exited_at_unix_secs.lock().await =
                    Some(chrono::Utc::now().timestamp() as u64);
                return Err(anyhow!(
                    "Session '{}' is not running",
                    self.config.session_id
                ));
            }
            self.last_activity_unix_secs
                .store(chrono::Utc::now().timestamp() as u64, Ordering::Relaxed);
            self.wait_for_prompt_ready().await?;
            if self.config.kind == AgentCliKind::Agy {
                self.wait_for_agy_composer(true, MAX_SUBMISSION_TIMEOUT)
                    .await?;
            }
            // Backend cancellation cannot establish whether a paste or Enter reached the pane.
            submission_attempted = true;
            *self.last_submission.lock().await = Some(Instant::now());
            self.backend
                .paste_text(&self.config.session_id, prompt, true)
                .await?;
            if self.config.kind == AgentCliKind::Agy {
                self.submit_agy_prompt(MAX_SUBMISSION_TIMEOUT).await?;
            } else {
                tokio::time::sleep(Duration::from_millis(80)).await;
                self.backend
                    .send_keys(&self.config.session_id, &["Enter".to_string()])
                    .await?;
            }
            Ok::<(), anyhow::Error>(())
        })
        .await;
        match submission {
            Ok(Ok(())) => {}
            result => {
                let detail = match result {
                    Ok(Err(error)) => error.to_string(),
                    Err(_) => {
                        "input composer did not become ready or submission exceeded 10s".to_string()
                    }
                    Ok(Ok(())) => unreachable!(),
                };
                let outcome = if submission_attempted {
                    "prompt may be pasted or submitted; inspect with tui_agent_read before resending"
                } else {
                    "prompt was not submitted"
                };
                return Err(anyhow!(
                    "Session '{}': {detail}; {outcome}",
                    self.config.session_id
                ));
            }
        }
        drop(interaction);
        let usage_primed = self.usage_cursor.lock().await.primed;
        if !usage_primed {
            self.prime_usage_cursor().await;
        }
        let execution_start = Instant::now();

        if !wait {
            let screen = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(100))
                .await
                .unwrap_or_default();
            let state = self.profile.classify_screen(&screen);
            *self.last_screen.lock().await = screen.clone();
            *self.last_state.lock().await = state.clone();

            return Ok(TuiTurnResult {
                session_id: self.config.session_id.clone(),
                agent: self.config.kind,
                state,
                response: String::new(),
                screen_snapshot: screen,
                extraction_source: "none (wait=false)".to_string(),
                duration_ms: start_time.elapsed().as_millis() as u64,
                attach_command: self.backend.attach_command(&self.config.session_id),
                unchanged_for_secs: 0,
                stall_hint: None,
                usage: Vec::new(),
            });
        }

        // Wait loop: Poll until turn completes or waiting approval
        let mut detector = QuiescenceDetector::new(Duration::from_millis(800));
        let poll_interval = Duration::from_millis(200);
        let mut final_state = TuiPaneState::Working { status_line: None };
        let mut final_screen = String::new();

        // Brief settling delay before first check
        tokio::time::sleep(Duration::from_millis(300)).await;

        while execution_start.elapsed() < timeout {
            if !self.backend.is_alive(&self.config.session_id).await? {
                final_state = TuiPaneState::Exited { exit_code: None };
                let mut exited = self.exited_at_unix_secs.lock().await;
                if exited.is_none() {
                    *exited = Some(chrono::Utc::now().timestamp() as u64);
                }
                break;
            }

            let raw_screen = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(100))
                .await
                .unwrap_or_default();
            final_screen = raw_screen.clone();
            let state = self.profile.classify_screen(&raw_screen);

            match &state {
                TuiPaneState::QuotaExceeded { .. } => {
                    final_state = state;
                    break;
                }
                TuiPaneState::WaitingApproval { .. } => {
                    final_state = state;
                    break;
                }
                TuiPaneState::Working { .. } => {
                    detector.mark_activity();
                    final_state = state;
                }
                TuiPaneState::IdlePrompt => {
                    final_state = state;
                    if detector.observe(&raw_screen, true, false) {
                        // Screen has settled and input prompt is steady
                        break;
                    }
                }
                _ => {
                    if detector.observe(&raw_screen, false, false) {
                        final_state = state;
                        break;
                    }
                }
            }

            tokio::time::sleep(poll_interval).await;
        }

        // Extract response: Lossless side-channel transcript first, fallback to stripped scrollback
        let mut offset_guard = self.transcript_offset.lock().await;
        let transcript_resp = self.profile.read_transcript_delta(
            &self.config.cwd,
            self.pid,
            self.config.resume_id.as_deref(),
            &mut offset_guard,
        );

        let (response, source) = if let Some(resp) = transcript_resp {
            (resp, "transcript+tui".to_string())
        } else {
            let scrollback = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(500))
                .await
                .unwrap_or_default();
            let stripped = self.profile.strip_chrome(&scrollback, prompt);
            (stripped, "tui_scrollback".to_string())
        };

        *self.last_screen.lock().await = final_screen.clone();
        *self.last_state.lock().await = final_state.clone();
        self.last_activity_unix_secs
            .store(chrono::Utc::now().timestamp() as u64, Ordering::Relaxed);

        Ok(TuiTurnResult {
            session_id: self.config.session_id.clone(),
            agent: self.config.kind,
            state: final_state,
            response,
            screen_snapshot: final_screen,
            extraction_source: source,
            duration_ms: start_time.elapsed().as_millis() as u64,
            attach_command: self.backend.attach_command(&self.config.session_id),
            unchanged_for_secs: 0,
            stall_hint: None,
            usage: self.take_usage().await,
        })
    }

    fn busy_error(&self) -> anyhow::Error {
        anyhow!(
            "Session '{}' is busy; prompt was not submitted. Poll with tui_agent_read until the previous turn has completed and state is idle_prompt",
            self.config.session_id
        )
    }

    async fn wait_for_prompt_ready(&self) -> Result<()> {
        // A finished pane does not change. QuiescenceDetector::observe stays false
        // until it sees activity, so a follow-up prompt would burn the 10s budget.
        let stability = Duration::from_millis(800);
        let mut stable_screen: Option<String> = None;
        let mut stable_since: Option<Instant> = None;
        let mut approved_screen = None;
        loop {
            let screen = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(100))
                .await?;
            let state = self.profile.classify_screen(&screen);
            *self.last_screen.lock().await = screen.clone();
            *self.last_state.lock().await = state.clone();
            match state {
                TuiPaneState::IdlePrompt => {
                    if stable_screen.as_deref() != Some(screen.as_str()) {
                        stable_screen = Some(screen.clone());
                        stable_since = Some(Instant::now());
                    }
                    let settled = stable_since.is_some_and(|at| at.elapsed() >= stability);
                    let last_submission = *self.last_submission.lock().await;
                    let ready = match last_submission {
                        None => true,
                        Some(at) => at.elapsed() >= Duration::from_secs(1) && settled,
                    };
                    if ready {
                        return Ok(());
                    }
                }
                TuiPaneState::Working { .. } => return Err(self.busy_error()),
                TuiPaneState::WaitingApproval { prompt_snippet } => {
                    stable_screen = None;
                    stable_since = None;
                    if !self.config.auto_approve {
                        return Err(anyhow!(
                            "Session '{}' is waiting for approval: {prompt_snippet}. Inspect with tui_agent_read or confirm with tui_agent_keys before sending a prompt",
                            self.config.session_id
                        ));
                    }
                    let clean = strip_ansi_codes(&screen);
                    if approved_screen.as_ref() != Some(&clean) {
                        self.backend
                            .send_keys(&self.config.session_id, &suggested_approval_keys(&screen))
                            .await?;
                        approved_screen = Some(clean);
                    }
                }
                TuiPaneState::QuotaExceeded { message } => {
                    return Err(anyhow!(
                        "Session '{}' hit quota limit: {message}",
                        self.config.session_id
                    ));
                }
                TuiPaneState::Exited { .. } => {
                    return Err(anyhow!(
                        "Session '{}' is not running",
                        self.config.session_id
                    ));
                }
                TuiPaneState::Initializing => {
                    stable_screen = None;
                    stable_since = None;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn wait_for_agy_composer(&self, expect_empty: bool, timeout: Duration) -> Result<String> {
        let deadline = Instant::now() + timeout;
        let mut previous = None;
        let mut stable_since = Instant::now();
        while Instant::now() < deadline {
            let screen = self
                .backend
                .capture_screen(&self.config.session_id, false, Some(100))
                .await?;
            if self.profile.classify_screen(&screen) == TuiPaneState::IdlePrompt {
                let text = self.profile.composer_text(&screen);
                let ready = match &text {
                    Some(value) => value.is_empty() == expect_empty,
                    None => expect_empty,
                };
                if ready {
                    let marker = text.unwrap_or_default();
                    if previous.as_ref() != Some(&marker) {
                        stable_since = Instant::now();
                        previous = Some(marker);
                    } else if stable_since.elapsed() >= Duration::from_millis(500) {
                        return Ok(previous.take().unwrap_or_default());
                    }
                } else {
                    previous = None;
                }
            } else {
                previous = None;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err(anyhow!(
            "Session '{}': agy input composer did not become ready; prompt was not submitted",
            self.config.session_id
        ))
    }

    async fn submit_agy_prompt(&self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout.min(Duration::from_secs(10));
        let pasted = self
            .wait_for_agy_composer(false, deadline.saturating_duration_since(Instant::now()))
            .await?;
        for _ in 0..3 {
            if Instant::now() >= deadline {
                break;
            }
            self.backend
                .send_keys(&self.config.session_id, &["Enter".to_string()])
                .await?;
            let check_until = (Instant::now() + Duration::from_secs(1)).min(deadline);
            let mut still_pending = false;
            while Instant::now() < check_until {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let screen = self
                    .backend
                    .capture_screen(&self.config.session_id, false, Some(100))
                    .await?;
                match self.profile.classify_screen(&screen) {
                    TuiPaneState::Working { .. } | TuiPaneState::WaitingApproval { .. } => {
                        return Ok(());
                    }
                    TuiPaneState::IdlePrompt => match self.profile.composer_text(&screen) {
                        Some(text) if text.is_empty() => return Ok(()),
                        Some(text) if text == pasted => still_pending = true,
                        _ => still_pending = false,
                    },
                    _ => still_pending = false,
                }
            }
            // Retry only while the original text is visibly still in the idle composer.
            if !still_pending {
                break;
            }
        }
        Err(anyhow!(
            "Session '{}': could not confirm agy submitted the prompt after Enter; inspect the TUI before resending",
            self.config.session_id
        ))
    }

    pub async fn send_keys(&self, keys: &[String]) -> Result<()> {
        let _interaction = tokio::time::timeout(MAX_SUBMISSION_TIMEOUT, self.interaction.lock())
            .await
            .map_err(|_| anyhow!("Session interaction is busy; keys were not sent"))?;
        self.last_activity_unix_secs
            .store(chrono::Utc::now().timestamp() as u64, Ordering::Relaxed);
        self.backend.send_keys(&self.config.session_id, keys).await
    }

    pub async fn read_state(
        &self,
        scrollback_lines: Option<i32>,
        include_ansi: bool,
    ) -> Result<TuiTurnResult> {
        let lines = scrollback_lines.unwrap_or(120);
        let screen = self
            .backend
            .capture_screen(&self.config.session_id, include_ansi, Some(lines))
            .await?;

        let plain = if include_ansi {
            strip_ansi_codes(&screen)
        } else {
            screen.clone()
        };

        let state = if self.backend.is_alive(&self.config.session_id).await? {
            self.profile.classify_screen(&plain)
        } else {
            let mut exited = self.exited_at_unix_secs.lock().await;
            if exited.is_none() {
                *exited = Some(chrono::Utc::now().timestamp() as u64);
            }
            TuiPaneState::Exited { exit_code: None }
        };

        let mut offset_guard = self.transcript_offset.lock().await;
        let delta = self.profile.read_transcript_delta(
            &self.config.cwd,
            self.pid,
            self.config.resume_id.as_deref(),
            &mut offset_guard,
        );

        *self.last_screen.lock().await = screen.clone();
        *self.last_state.lock().await = state.clone();

        Ok(TuiTurnResult {
            session_id: self.config.session_id.clone(),
            agent: self.config.kind,
            state,
            response: delta.unwrap_or_default(),
            screen_snapshot: screen,
            extraction_source: "read_poll".to_string(),
            duration_ms: 0,
            unchanged_for_secs: 0,
            stall_hint: None,
            attach_command: self.backend.attach_command(&self.config.session_id),
            usage: Vec::new(),
        })
    }

    pub async fn read_for_tool(
        &self,
        scrollback_lines: Option<i32>,
        include_ansi: bool,
        wait_secs: u64,
    ) -> Result<TuiTurnResult> {
        self.read_for_tool_with(scrollback_lines, include_ansi, Some(wait_secs))
            .await
    }

    /// With `wait_secs = None` the budget is 30s, escalating to the 60s maximum once a
    /// working session's screen has been unchanged for at least 30s.
    pub async fn read_for_tool_with(
        &self,
        scrollback_lines: Option<i32>,
        include_ansi: bool,
        wait_secs: Option<u64>,
    ) -> Result<TuiTurnResult> {
        let started = Instant::now();
        let (mut changed_at, mut last_fingerprint, previously_working) = {
            let previous = self.last_tool_read.lock().await;
            match previous.as_ref() {
                Some(mark) => (
                    mark.changed_at,
                    Some(mark.fingerprint.clone()),
                    mark.state == "working",
                ),
                None => (started, None, false),
            }
        };
        let wait_secs = wait_secs
            .unwrap_or_else(|| {
                if previously_working && changed_at.elapsed() >= ESCALATED_READ_WAIT_AFTER {
                    MAX_READ_WAIT_SECS
                } else {
                    DEFAULT_READ_WAIT_SECS
                }
            })
            .min(MAX_READ_WAIT_SECS);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(wait_secs);
        let mut turn = tokio::time::timeout(
            Duration::from_secs(if wait_secs == 0 {
                10
            } else {
                wait_secs.min(10)
            }),
            self.read_state(scrollback_lines, include_ansi),
        )
        .await
        .map_err(|_| anyhow!("Session read timed out; the agent has not been interrupted"))??;
        let mut response = std::mem::take(&mut turn.response);
        let mut observe = |screen: &str, changed_at: &mut Instant| {
            let fingerprint = screen_fingerprint(screen);
            if last_fingerprint.as_ref() != Some(&fingerprint) {
                *changed_at = Instant::now();
                last_fingerprint = Some(fingerprint);
            }
        };
        observe(&turn.screen_snapshot, &mut changed_at);
        while matches!(
            turn.state,
            TuiPaneState::Working { .. } | TuiPaneState::Initializing
        ) && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep_until(
                deadline.min(tokio::time::Instant::now() + Duration::from_secs(1)),
            )
            .await;
            let next =
                tokio::time::timeout_at(deadline, self.read_state(scrollback_lines, include_ansi))
                    .await;
            match next {
                Ok(result) => {
                    turn = result?;
                    response.push_str(&turn.response);
                    observe(&turn.screen_snapshot, &mut changed_at);
                }
                Err(_) => break,
            }
        }
        turn.response = response;
        turn.duration_ms = started.elapsed().as_millis() as u64;
        let unchanged_for = changed_at.elapsed();
        turn.unchanged_for_secs = unchanged_for.as_secs();
        if matches!(turn.state, TuiPaneState::Working { .. }) && unchanged_for >= STALL_THRESHOLD {
            turn.stall_hint = Some(format!(
                "Screen has not changed for {} minutes while the session reports working; it may be stuck. Inspect the screen, consider tui_agent_keys to answer a hidden prompt, or stop the session. Do not resend the prompt.",
                unchanged_for.as_secs() / 60
            ));
        }
        let mut previous = self.last_tool_read.lock().await;
        let state_label = turn.state.label().to_string();
        let screen = turn.screen_snapshot.clone();
        if previous
            .as_ref()
            .is_some_and(|mark| mark.state == state_label && mark.screen == screen)
        {
            turn.screen_snapshot = "Screen unchanged since the previous tool read. If still working, continue waiting; elapsed time alone is not a reason to interrupt.".to_string();
        }
        *previous = Some(ToolReadMark {
            state: state_label,
            screen,
            fingerprint: last_fingerprint.unwrap_or_default(),
            changed_at,
        });
        turn.extraction_source = "read_wait".to_string();
        turn.usage = self.take_usage().await;
        Ok(turn)
    }

    pub async fn stop(&self) -> Result<()> {
        // Attempt clean interrupt/exit before destroying session
        let _ = self
            .backend
            .send_keys(
                &self.config.session_id,
                &["Escape".to_string(), "C-c".to_string()],
            )
            .await;
        tokio::time::sleep(Duration::from_millis(150)).await;

        self.backend.kill_pane(&self.config.session_id).await?;
        *self.last_state.lock().await = TuiPaneState::Exited { exit_code: Some(0) };
        let mut exited = self.exited_at_unix_secs.lock().await;
        if exited.is_none() {
            *exited = Some(chrono::Utc::now().timestamp() as u64);
        }
        Ok(())
    }
}

pub struct TuiSessionManager {
    sessions: Arc<RwLock<HashMap<String, Arc<TuiSessionHandle>>>>,
    backend: Arc<dyn MultiplexerBackend>,
}

impl Default for TuiSessionManager {
    fn default() -> Self {
        Self::new("openduck")
    }
}

impl TuiSessionManager {
    pub fn new(socket_name: impl Into<String>) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            backend: Arc::new(TmuxBackend::new(socket_name)),
        }
    }

    pub fn with_backend(backend: Arc<dyn MultiplexerBackend>) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            backend,
        }
    }

    pub async fn start_session(
        &self,
        mut config: TuiSessionConfig,
    ) -> Result<Arc<TuiSessionHandle>> {
        let _ = self.reclaim_stale_sessions().await;
        config.model = config
            .model
            .take()
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty());

        if config.effort.is_none()
            || config.https_proxy.is_none()
            || config.idle_timeout_mins.is_none()
            || config.exited_retention_mins.is_none()
            || config.model.is_none()
        {
            let settings = discover_global_harness_settings(Some(&config.cwd));
            if config.effort.is_none() {
                config.effort = settings
                    .tui_sessions
                    .get(&config.kind.to_string())
                    .and_then(|defaults| defaults.effort.clone())
                    .or_else(|| {
                        settings
                            .tui_sessions
                            .get("default")
                            .and_then(|defaults| defaults.effort.clone())
                    });
            }
            if config.https_proxy.is_none() {
                config.https_proxy = settings
                    .tui_sessions
                    .get(&config.kind.to_string())
                    .and_then(|defaults| defaults.https_proxy.clone())
                    .or_else(|| {
                        settings
                            .tui_sessions
                            .get("default")
                            .and_then(|defaults| defaults.https_proxy.clone())
                    });
            }
            if config.idle_timeout_mins.is_none() {
                config.idle_timeout_mins = settings
                    .tui_sessions
                    .get(&config.kind.to_string())
                    .and_then(|defaults| defaults.idle_timeout_mins)
                    .or_else(|| {
                        settings
                            .tui_sessions
                            .get("default")
                            .and_then(|defaults| defaults.idle_timeout_mins)
                    });
            }
            if config.exited_retention_mins.is_none() {
                config.exited_retention_mins = settings
                    .tui_sessions
                    .get(&config.kind.to_string())
                    .and_then(|defaults| defaults.exited_retention_mins)
                    .or_else(|| {
                        settings
                            .tui_sessions
                            .get("default")
                            .and_then(|defaults| defaults.exited_retention_mins)
                    });
            }
            if config.model.is_none() {
                config.model = settings
                    .tui_sessions
                    .get(&config.kind.to_string())
                    .and_then(|defaults| defaults.resolved_model().map(ToOwned::to_owned))
                    .or_else(|| {
                        settings
                            .tui_sessions
                            .get("default")
                            .and_then(|defaults| defaults.resolved_model().map(ToOwned::to_owned))
                    })
                    .and_then(|model| is_safe_model_token(&model).then_some(model));
            }
        }
        config.model = resolve_startup_model(config.kind, config.model.take()).await?;
        let profile = profile_for_kind(config.kind);
        let cmd = profile
            .build_launch_command(&config)
            .context("Failed to build agent CLI launch command")?;

        let mut env = config.env.clone();
        if let Some(proxy) = &config.https_proxy {
            let proxy_vars = [
                "HTTP_PROXY",
                "http_proxy",
                "HTTPS_PROXY",
                "https_proxy",
                "ALL_PROXY",
                "all_proxy",
            ];
            for var in &proxy_vars {
                env.retain(|(key, _)| key != *var);
            }
            if !proxy.trim().is_empty() && proxy != "direct" {
                env.push(("HTTPS_PROXY".to_string(), proxy.clone()));
                env.push(("https_proxy".to_string(), proxy.clone()));
                env.push(("HTTP_PROXY".to_string(), proxy.clone()));
                env.push(("http_proxy".to_string(), proxy.clone()));
                env.push(("ALL_PROXY".to_string(), proxy.clone()));
                env.push(("all_proxy".to_string(), proxy.clone()));
            } else {
                for var in &proxy_vars {
                    env.push((var.to_string(), String::new()));
                }
            }
        }

        let pid = self
            .backend
            .spawn_pane(
                &config.session_id,
                &cmd,
                &config.cwd,
                config.cols,
                config.rows,
                &env,
            )
            .await
            .context("Failed to spawn tmux session pane")?;

        // Initialize transcript byte offset so we only capture future turns
        let mut initial_offset = 0u64;
        let _ = profile.read_transcript_delta(
            &config.cwd,
            pid,
            config.resume_id.as_deref(),
            &mut initial_offset,
        );

        let now = chrono::Utc::now().timestamp() as u64;
        let handle = Arc::new(TuiSessionHandle {
            config: config.clone(),
            backend: self.backend.clone(),
            profile,
            pid,
            created_at_unix_secs: now,
            last_activity_unix_secs: AtomicU64::new(now),
            exited_at_unix_secs: Mutex::new(None),
            transcript_offset: Mutex::new(initial_offset),
            last_screen: Mutex::new(String::new()),
            last_state: Mutex::new(TuiPaneState::Initializing),
            active_model: Mutex::new(config.model.clone()),
            interaction: Mutex::new(()),
            prompt_operation: Mutex::new(()),
            last_submission: Mutex::new(None),
            last_tool_read: Mutex::new(None),
            usage_cursor: Mutex::new(TuiUsageCursor::default()),
        });

        self.sessions
            .write()
            .await
            .insert(config.session_id.clone(), handle.clone());

        handle
            .settle_startup(Duration::from_secs(10))
            .await
            .with_context(|| {
                format!(
                    "Session '{}' started, but startup handling failed; inspect it with tui_agent_read",
                    config.session_id
                )
            })?;

        handle.prime_usage_cursor().await;
        Ok(handle)
    }

    pub async fn get_session(&self, id: &str) -> Result<Arc<TuiSessionHandle>> {
        let guard = self.sessions.read().await;
        guard
            .get(id)
            .cloned()
            .ok_or_else(|| anyhow!("TUI session '{}' not found", id))
    }

    pub async fn switch_model(&self, id: &str, new_model: &str) -> Result<String> {
        let handle = self.get_session(id).await?;
        handle.switch_model(new_model).await
    }

    pub async fn active_model(&self, id: &str) -> Result<Option<String>> {
        let handle = self.get_session(id).await?;
        Ok(handle.active_model().await)
    }

    pub async fn list_sessions(&self, include_screen_preview: bool) -> Vec<TuiSessionSummary> {
        let _ = self.reclaim_stale_sessions().await;
        let guard = self.sessions.read().await;
        let mut summaries = Vec::new();
        let now = chrono::Utc::now().timestamp() as u64;

        for (id, handle) in guard.iter() {
            let is_alive = handle.backend.is_alive(id).await.unwrap_or(false);
            let state = if is_alive {
                handle.last_state.lock().await.clone()
            } else {
                let mut exited = handle.exited_at_unix_secs.lock().await;
                if exited.is_none() {
                    *exited = Some(now);
                }
                TuiPaneState::Exited { exit_code: None }
            };

            let screen_preview = if include_screen_preview {
                handle
                    .backend
                    .capture_screen(id, false, Some(24))
                    .await
                    .ok()
            } else {
                None
            };

            let active = handle.active_model().await;
            summaries.push(TuiSessionSummary {
                session_id: id.clone(),
                kind: handle.config.kind,
                pid: Some(handle.pid),
                cwd: handle.config.cwd.to_string_lossy().to_string(),
                model: handle.config.model.clone(),
                active_model: active.clone(),
                current_model: active,
                state,
                attach_command: handle.backend.attach_command(id),
                created_at_unix_secs: handle.created_at_unix_secs,
                last_activity_unix_secs: handle.last_activity_unix_secs.load(Ordering::Relaxed),
                exited_at_unix_secs: *handle.exited_at_unix_secs.lock().await,
                screen_preview,
            });
        }

        summaries.sort_by_key(|b| std::cmp::Reverse(b.created_at_unix_secs));
        summaries
    }

    pub async fn reclaim_stale_sessions(&self) -> Vec<String> {
        let now = chrono::Utc::now().timestamp() as u64;
        let mut to_reclaim = Vec::new();

        {
            let guard = self.sessions.read().await;
            for (id, handle) in guard.iter() {
                let is_alive = handle.backend.is_alive(id).await.unwrap_or(false);
                if !is_alive {
                    let mut exited_guard = handle.exited_at_unix_secs.lock().await;
                    let exited_at = match *exited_guard {
                        Some(t) => t,
                        None => {
                            *exited_guard = Some(now);
                            now
                        }
                    };
                    let retention_secs = handle.config.exited_retention_mins.unwrap_or(10) * 60;
                    if now.saturating_sub(exited_at) >= retention_secs {
                        to_reclaim.push(id.clone());
                    }
                } else if let Some(idle_mins) = handle.config.idle_timeout_mins {
                    let state = handle.last_state.lock().await.clone();
                    if !state.is_working() {
                        let last_activity = handle.last_activity_unix_secs.load(Ordering::Relaxed);
                        if now.saturating_sub(last_activity) >= idle_mins * 60 {
                            to_reclaim.push(id.clone());
                        }
                    }
                }
            }
        }

        let mut reclaimed = Vec::new();
        for id in to_reclaim {
            if let Ok(handle) = self.get_session(&id).await {
                let _ = handle.stop().await;
                self.sessions.write().await.remove(&id);
                reclaimed.push(id);
            }
        }

        reclaimed
    }

    pub async fn stop_session(&self, id: &str) -> Result<()> {
        let session = self.get_session(id).await?;
        session.stop().await?;
        self.sessions.write().await.remove(id);
        Ok(())
    }
}

async fn resolve_startup_model(
    kind: AgentCliKind,
    requested: Option<String>,
) -> Result<Option<String>> {
    let Some(requested) = requested else {
        return Ok(None);
    };
    if !is_safe_model_token(&requested) {
        return Err(anyhow!(
            "Invalid model '{requested}': rejected unsafe characters"
        ));
    }
    Ok(Some(canonicalize_known_model(kind, &requested).await))
}

async fn canonicalize_runtime_model(kind: AgentCliKind, requested: &str) -> Result<String> {
    let trimmed = requested.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Model must not be empty"));
    }
    if !is_safe_model_token(trimmed) {
        return Err(anyhow!(
            "Invalid model '{trimmed}': rejected unsafe characters"
        ));
    }
    let canonical = canonicalize_known_model(kind, trimmed).await;
    let entry = AgentModelCatalog::new().get_models(kind).await;
    let listed = entry.models.iter().any(|model| model.id == canonical);
    if listed || entry.supports_free_text {
        Ok(canonical)
    } else {
        Err(anyhow!(
            "Invalid model '{trimmed}' for agent '{kind}': not in catalog"
        ))
    }
}

async fn canonicalize_known_model(kind: AgentCliKind, requested: &str) -> String {
    let entry = AgentModelCatalog::new().get_models(kind).await;
    entry
        .models
        .iter()
        .find(|model| {
            model.id.eq_ignore_ascii_case(requested)
                || model.display_name.eq_ignore_ascii_case(requested)
        })
        .map(|model| model.id.clone())
        .unwrap_or_else(|| requested.to_string())
}
