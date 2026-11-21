//! Cost & Quality Receipt — the shareable task settlement report.
//!
//! Rendered at the end of every task run (CLI terminal, Web Hub, PDF export)
//! from data that already exists in the trajectory: token usage, provider
//! calls with per-call cost, test output, modified files, git diff stats, and
//! subtask outcomes. This module is the single source of truth for the
//! numbers. The Markdown block and the terminal card show the same headline.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::eval::subtask::SubtaskOutcome;
use crate::policy::AgentAction;
use crate::telemetry::{ProviderCallRecord, TaskProviderStats, TrajectoryStep};
use crate::types::RunStatus;

/// Published list price for the single-flagship baseline.
///
/// Source: bundled canonical registry `302ai/gpt-5-pro`
/// (`crates/openduck-provider-types/src/canonical/data/canonical_models.json`),
/// USD per million tokens. The receipt prices this run's actual input and
/// output tokens at that rate. It does not invert a blended call cost into a
/// per-token rate.
pub const FLAGSHIP_BASELINE_MODEL: &str = "gpt-5-pro";
pub const FLAGSHIP_INPUT_USD_PER_MILLION: f64 = 15.0;
pub const FLAGSHIP_OUTPUT_USD_PER_MILLION: f64 = 120.0;

/// Cost & quality snapshot for a single completed task run.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CostQualityReceipt {
    pub task_id: String,
    pub status: RunStatus,
    pub duration_ms: u128,
    pub step_count: usize,
    pub tool_calls_count: usize,
    pub files_modified: Vec<String>,
    /// Named paths, or a higher count parsed from `git diff --stat`.
    #[serde(default)]
    pub files_changed: usize,
    pub commit_count: usize,
    pub test_pass_rate: Option<f64>,
    pub test_summary: Option<String>,
    pub total_cost: Option<f64>,
    /// Cost attributed to each role (scheduler / design / coding / review).
    pub role_costs: BTreeMap<String, f64>,
    /// Estimated cost if the whole task had used one flagship model.
    pub single_flagship_cost: Option<f64>,
    /// Model id whose published list price produced `single_flagship_cost`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub flagship_model: String,
    /// money saved vs. single-flagship baseline (flagship - total).
    pub savings: Option<f64>,
    /// savings expressed as a fraction (0.0 - 1.0) of the flagship baseline.
    pub savings_ratio: Option<f64>,
    /// Per-model cost detail, keyed by provider:model.
    pub model_costs: BTreeMap<String, f64>,
    /// Token counts per model, including tui_agent sessions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_usage: Vec<ModelUsageLine>,
    /// Dollars spent on calls the adaptive router sent to the economy tier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub economy_cost: Option<f64>,
    /// What those same tokens would have cost on the regular-tier model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub economy_regular_cost: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub economy_savings: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub economy_savings_ratio: Option<f64>,
    /// Regular model the economy tokens were priced against.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub economy_baseline_model: String,
}

/// One model's token usage on the settlement card.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsageLine {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adaptive_tier: Option<String>,
    pub calls: u32,
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    /// `provider` for a billed provider call, `tui` for a tui_agent session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Role labels used in the per-role cost breakdown. Kept as plain strings so
/// the receipt stays serializable without a enum/crate dependency; UI
/// surfaces may localize these labels.
pub const ROLE_SCHEDULER: &str = "scheduler";
pub const ROLE_DESIGN: &str = "design";
pub const ROLE_CODING: &str = "coding";
pub const ROLE_REVIEW: &str = "review";
pub const ROLE_OTHER: &str = "other";

const NAMED_ROLES: [&str; 4] = [ROLE_SCHEDULER, ROLE_DESIGN, ROLE_CODING, ROLE_REVIEW];

pub fn files_changed_count(receipt: &CostQualityReceipt) -> usize {
    receipt.files_changed.max(receipt.files_modified.len())
}

fn model_key(call: &ProviderCallRecord) -> String {
    match &call.adaptive_tier {
        Some(tier) => format!("{}:{}:{}", call.provider, tier, call.model),
        None => format!("{}:{}", call.provider, call.model),
    }
}

fn is_modifying_action(action: &AgentAction) -> bool {
    match action {
        AgentAction::CallTools(calls) => calls.iter().any(|c| {
            if c.error.is_some() {
                return false;
            }
            match c.name.as_str() {
                "write_file" | "write" => true,
                "edit_file" | "patch_file" | "apply_diff" | "str_replace" => true,
                "shell" | "bash" => {
                    let cmd = c
                        .arguments
                        .get("command")
                        .or_else(|| c.arguments.get("cmd"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    cmd.contains("git commit") || cmd.contains("mv ") || cmd.contains("rm ")
                }
                _ => false,
            }
        }),
        _ => false,
    }
}

fn looks_like_test_output(output: &str) -> bool {
    output.contains("test result:")
        || output.contains("FAILED")
        || output.contains("PASSED")
        || output.contains("Tests:")
}

fn test_outcome_line(output: &str) -> Option<String> {
    output
        .lines()
        .find(|l| l.contains("test result:") || l.contains("Tests:") || l.contains("FAILED"))
        .map(|l| l.trim().to_string())
}

/// Parse a `test result:` line into an optional pass rate.
/// Accepts `ok. 42 passed; 3 failed`, `FAILED. 5 passed; 1 failed`,
/// `passed 10 / 12 tests` and similar.
pub fn parse_test_pass_rate(line: &str) -> Option<f64> {
    let lower = line.to_ascii_lowercase();
    let (passed, failed) = if lower.contains("passed") && lower.contains("failed") {
        let passed = extract_num_after(&lower, "passed")?;
        let failed = extract_num_before(&lower, "failed")?;
        (passed, failed)
    } else {
        // Fallback: total after "test result:" when no breakdown is present.
        let total = lower
            .split("test result:")
            .nth(1)?
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse::<u64>()
            .ok()?;
        if total == 0 {
            return None;
        }
        // Without a passed/failed split we can only guess; treat the whole
        // line as passed count when it reads "ok".
        let ok = lower.contains("ok");
        if ok {
            return Some(1.0);
        }
        return None;
    };
    if passed + failed == 0 {
        return None;
    }
    Some(passed as f64 / (passed + failed) as f64)
}

fn extract_num_after(text: &str, needle: &str) -> Option<u64> {
    let (before, _) = text.split_once(needle)?;
    before
        .rsplit(|c: char| !c.is_ascii_digit())
        .find(|s| !s.is_empty())
        .and_then(|s| s.parse::<u64>().ok())
}

fn extract_num_before(text: &str, needle: &str) -> Option<u64> {
    // In "42 passed; 3 failed", the count sits immediately before "failed".
    // Use rsplit_once so "FAILED. 5 passed; 1 failed" matches the count, not
    // the "FAILED" status word that also contains the needle.
    let (before, _) = text.rsplit_once(needle)?;
    before
        .rsplit(|c: char| !c.is_ascii_digit())
        .find(|s| !s.is_empty())
        .and_then(|s| s.parse::<u64>().ok())
}

/// Collect modified files, commit count, test results, and a git diff file
/// count from a trajectory.
pub fn collect_work_stats(
    steps: &[TrajectoryStep],
) -> (Vec<String>, usize, Option<f64>, Option<String>, usize) {
    let mut files: Vec<String> = Vec::new();
    let mut commits: usize = 0;
    let mut test_lines: Vec<(usize, String)> = Vec::new();
    let mut diff_files: usize = 0;

    for step in steps {
        let AgentAction::CallTools(calls) = &step.action else {
            continue;
        };
        let results = step.tool_results.as_deref().unwrap_or(&[]);
        for call in calls {
            let result = results.iter().find(|r| r.id == call.id);
            let output = result.map(|r| r.output.clone()).unwrap_or_default();
            match call.name.as_str() {
                "write_file" | "write" | "edit_file" | "patch_file" | "apply_diff"
                | "str_replace" => {
                    let path = call
                        .arguments
                        .get("path")
                        .or_else(|| call.arguments.get("file"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .trim()
                        .to_string();
                    if !path.is_empty() && !is_scratch_or_note_path(&path) {
                        push_unique(&mut files, path);
                    }
                }
                "shell" | "bash" => {
                    let cmd = call
                        .arguments
                        .get("command")
                        .or_else(|| call.arguments.get("cmd"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let lower = cmd.to_ascii_lowercase();
                    if lower.contains("git commit") {
                        commits += 1;
                    }
                    if looks_like_test_output(&output) {
                        if let Some(line) = test_outcome_line(&output) {
                            test_lines.push((step.step_number, line));
                        }
                    }
                    diff_files = diff_files.max(diff_stat_file_count(&output));
                    for path in extract_write_paths_from_shell(cmd) {
                        if !is_scratch_or_note_path(&path) {
                            push_unique(&mut files, path);
                        }
                    }
                }
                _ => {
                    diff_files = diff_files.max(diff_stat_file_count(&output));
                }
            }
        }
    }

    let (pass_rate, summary) = if let Some((_, last_line)) = test_lines.last() {
        (parse_test_pass_rate(last_line), Some(last_line.clone()))
    } else {
        (None, None)
    };

    (files, commits, pass_rate, summary, diff_files)
}

/// Largest `N file(s) changed` count in a `git diff --stat` / `--shortstat` blob.
pub fn diff_stat_file_count(output: &str) -> usize {
    let mut max_count = 0usize;
    for line in output.lines() {
        if let Some(count) = parse_files_changed_line(line) {
            max_count = max_count.max(count);
        }
    }
    max_count
}

fn parse_files_changed_line(line: &str) -> Option<usize> {
    let lower = line.to_ascii_lowercase();
    let marker = if lower.contains(" files changed") {
        " files changed"
    } else if lower.contains(" file changed") {
        " file changed"
    } else {
        return None;
    };
    let idx = lower.find(marker)?;
    let before = lower[..idx].trim();
    let digits: String = before
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

fn push_unique(items: &mut Vec<String>, path: String) {
    if !items.iter().any(|p| p == &path) {
        items.push(path);
    }
}

pub fn is_scratch_or_note_path(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    lower.contains("/.agent/")
        || lower.contains(".agent/notes")
        || lower.contains("notes-plan")
        || lower.contains("scratch")
}

fn extract_write_paths_from_shell(cmd: &str) -> Vec<String> {
    let lower = cmd.to_ascii_lowercase();
    if !lower.contains("write(") && !lower.contains("open(") {
        return vec![];
    }
    // crude heuristic: quoted strings on lines that mention write/open
    let mut out = Vec::new();
    for line in cmd.lines() {
        let l = line.to_ascii_lowercase();
        if !l.contains("write(") && !l.contains("open(") {
            continue;
        }
        for part in line.split(['"', '\'']) {
            let p = part.trim();
            if p.ends_with(".rs")
                || p.ends_with(".py")
                || p.ends_with(".ts")
                || p.ends_with(".tsx")
                || p.ends_with(".js")
                || p.ends_with(".md")
                || p.ends_with(".yaml")
                || p.ends_with(".yml")
                || p.ends_with(".toml")
                || p.ends_with(".json")
            {
                out.push(p.to_string());
            }
        }
    }
    out
}

/// Attribute a provider call to a seat.
///
/// The seat is who was billed. A cheap orchestrator model is the scheduler.
/// Codex-class and other flagship design models are design. Grok / AGY spend
/// is coding, unless that step is a review pass that does not edit files.
pub fn infer_role(call: &ProviderCallRecord, action: &AgentAction) -> &'static str {
    let model = call.model.to_ascii_lowercase();
    let modifying = is_modifying_action(action);
    let scheduler =
        call.adaptive_tier.as_deref() == Some("economy") || looks_like_scheduler_model(&model);
    if looks_like_design_model(&model) {
        return ROLE_DESIGN;
    }
    if !modifying && !scheduler && is_review_step(action) {
        return ROLE_REVIEW;
    }
    if scheduler && !modifying {
        return ROLE_SCHEDULER;
    }
    if modifying || looks_like_coding_model(&model) {
        return ROLE_CODING;
    }
    if scheduler {
        return ROLE_SCHEDULER;
    }
    ROLE_OTHER
}

fn looks_like_design_model(model: &str) -> bool {
    if looks_like_scheduler_model(model) {
        return false;
    }
    model.contains("codex")
        || model.contains("sonnet")
        || model.contains("opus")
        || has_model_token(model, "o1")
        || has_model_token(model, "o3")
        || has_model_token(model, "o4")
        || model.contains("gpt-4")
        || model.contains("gpt-5")
        || model.contains("gemini-2.5-pro")
        || model.contains("claude-3-7")
        || model.contains("claude-sonnet")
}

fn looks_like_scheduler_model(model: &str) -> bool {
    if model.contains("grok") || model.contains("codex") || model.contains("agy") {
        return false;
    }
    model.contains("haiku")
        || model.contains("mini")
        || model.contains("flash")
        || model.contains("llama")
        || model.contains("qwen")
        || model.contains("deepseek")
}

fn looks_like_coding_model(model: &str) -> bool {
    model.contains("grok")
        || model.contains("agy")
        || model.contains("codestral")
        || model.contains("composer")
}

fn has_model_token(model: &str, token: &str) -> bool {
    model
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part == token)
}

fn is_review_step(action: &AgentAction) -> bool {
    let AgentAction::CallTools(calls) = action else {
        return false;
    };
    calls.iter().any(|call| {
        if call.error.is_some() {
            return false;
        }
        let name = call.name.to_ascii_lowercase();
        if name.contains("review") {
            return true;
        }
        let agent = call
            .arguments
            .get("agent")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let coding_seat =
            agent == "grok" || agent == "agy" || name.contains("grok") || name.contains("agy");
        let delegated = name.contains("tui_agent") || coding_seat;
        delegated && coding_seat && review_intent(&call.arguments.to_string())
    })
}

fn review_intent(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("code review")
        || lower.contains("review the diff")
        || lower.contains("review the code")
        || lower.contains("review this")
        || lower.contains("full review")
        || text.contains("代码审查")
        || text.contains("审查代码")
        || text.contains("审查这次")
}

/// Build a receipt from a task execution result.
#[allow(clippy::too_many_arguments)]
pub fn build_receipt(
    task_id: &str,
    status: RunStatus,
    duration_ms: u128,
    step_count: usize,
    tool_calls_count: usize,
    steps: &[TrajectoryStep],
    provider_stats: Option<&TaskProviderStats>,
    completed_subtasks: &[SubtaskOutcome],
) -> CostQualityReceipt {
    build_receipt_with_rates(
        task_id,
        status,
        duration_ms,
        step_count,
        tool_calls_count,
        steps,
        provider_stats,
        completed_subtasks,
        &BTreeMap::new(),
    )
}

/// `extra_rates` maps a model id to `(input, output)` USD per million tokens.
/// Production passes an empty map and uses the canonical registry, then the
/// public price cache.
#[allow(clippy::too_many_arguments)]
fn build_receipt_with_rates(
    task_id: &str,
    status: RunStatus,
    duration_ms: u128,
    step_count: usize,
    tool_calls_count: usize,
    steps: &[TrajectoryStep],
    provider_stats: Option<&TaskProviderStats>,
    completed_subtasks: &[SubtaskOutcome],
    extra_rates: &BTreeMap<String, (f64, f64)>,
) -> CostQualityReceipt {
    let (files, commits, pass_rate, test_summary, diff_files) = collect_work_stats(steps);

    // Subtask outcomes provide a more accurate modified-file list when
    // present (each subtask records exactly which files it changed).
    let mut all_files = files;
    for outcome in completed_subtasks {
        for f in &outcome.modified_files {
            push_unique(&mut all_files, f.clone());
        }
    }
    let files_changed = all_files.len().max(diff_files);

    let stats = provider_stats
        .cloned()
        .unwrap_or_else(|| TaskProviderStats::from_steps(steps, None));

    let mut needs_price = false;
    for step in steps {
        if let Some(calls) = &step.provider_calls {
            for call in calls {
                let (input, output) = call_tokens(call);
                if call.cost.is_none() && input + output > 0 {
                    needs_price = true;
                }
            }
        }
    }
    let tui_usage = collect_tui_usage(steps);
    if tui_usage
        .iter()
        .any(|usage| usage.cost.is_none() && usage.input_tokens + usage.output_tokens > 0)
    {
        needs_price = true;
    }
    if needs_price {
        crate::public_prices::ensure_public_price_cache();
    }

    let mut model_costs: BTreeMap<String, f64> = BTreeMap::new();
    let mut usage_acc: BTreeMap<String, UsageAcc> = BTreeMap::new();
    let mut role_costs: BTreeMap<String, f64> = BTreeMap::new();
    let mut total_sum = 0.0;
    let mut any_cost = false;
    let mut economy = EconomyAcc::default();
    let mut flagship_input = stats.input_tokens.max(0);
    let mut flagship_output = stats.output_tokens.max(0);

    for step in steps {
        if let Some(calls) = &step.provider_calls {
            for call in calls {
                let (input, output) = call_tokens(call);
                let cost = call.cost.or_else(|| {
                    price_tokens(&call.provider, &call.model, input, output, extra_rates)
                });
                add_usage(
                    &mut usage_acc,
                    &model_key(call),
                    &call.provider,
                    &call.model,
                    call.adaptive_tier.clone(),
                    input,
                    output,
                    cost,
                    "provider",
                );
                if let Some(cost) = cost {
                    *model_costs.entry(model_key(call)).or_insert(0.0) += cost;
                    *role_costs
                        .entry(infer_role(call, &step.action).to_string())
                        .or_insert(0.0) += cost;
                    total_sum += cost;
                    any_cost = true;
                }
                if call.adaptive_tier.as_deref() == Some("economy") && input + output > 0 {
                    economy.observe(call, input, output, cost, extra_rates);
                }
            }
        }
    }

    for usage in &tui_usage {
        let cost = usage.cost.or_else(|| {
            price_tokens(
                &usage.agent,
                &usage.model,
                usage.input_tokens,
                usage.output_tokens,
                extra_rates,
            )
        });
        let key = format!("tui:{}:{}", usage.agent, usage.model);
        add_usage(
            &mut usage_acc,
            &key,
            &usage.agent,
            &usage.model,
            None,
            usage.input_tokens,
            usage.output_tokens,
            cost,
            "tui",
        );
        if let Some(cost) = cost {
            *model_costs.entry(key).or_insert(0.0) += cost;
            let role = tui_role(&usage.agent, usage.review);
            *role_costs.entry(role.to_string()).or_insert(0.0) += cost;
            total_sum += cost;
            any_cost = true;
            flagship_input += usage.input_tokens.max(0);
            flagship_output += usage.output_tokens.max(0);
        }
    }

    let total_cost = if any_cost { Some(total_sum) } else { None };
    if role_costs.is_empty() {
        if let Some(cost) = total_cost {
            role_costs.insert(ROLE_OTHER.to_string(), cost);
        }
    }

    let model_usage = usage_acc
        .into_values()
        .map(ModelUsageLine::from)
        .collect::<Vec<_>>();
    let (
        economy_cost,
        economy_regular_cost,
        economy_savings,
        economy_savings_ratio,
        economy_baseline_model,
    ) = economy.finish();

    let flagship_cost = flagship_from_tokens(flagship_input, flagship_output);
    let flagship_model = if flagship_cost.is_some() {
        FLAGSHIP_BASELINE_MODEL.to_string()
    } else {
        String::new()
    };

    let savings = match (total_cost, flagship_cost) {
        (Some(total), Some(flagship)) => Some((flagship - total).max(0.0)),
        _ => None,
    };
    let savings_ratio = match (savings, flagship_cost) {
        (Some(saved), Some(flagship)) if flagship > 0.0 => Some(saved / flagship),
        _ => None,
    };

    CostQualityReceipt {
        task_id: task_id.to_string(),
        status,
        duration_ms,
        step_count,
        tool_calls_count,
        files_modified: all_files,
        files_changed,
        commit_count: commits,
        test_pass_rate: pass_rate,
        test_summary,
        total_cost,
        role_costs,
        single_flagship_cost: flagship_cost,
        flagship_model,
        savings,
        savings_ratio,
        model_costs,
        model_usage,
        economy_cost,
        economy_regular_cost,
        economy_savings,
        economy_savings_ratio,
        economy_baseline_model,
    }
}

struct UsageAcc {
    provider: String,
    model: String,
    adaptive_tier: Option<String>,
    calls: u32,
    input_tokens: i64,
    output_tokens: i64,
    cost: f64,
    has_cost: bool,
    source: String,
}

impl From<UsageAcc> for ModelUsageLine {
    fn from(acc: UsageAcc) -> Self {
        Self {
            provider: acc.provider,
            model: acc.model,
            adaptive_tier: acc.adaptive_tier,
            calls: acc.calls,
            input_tokens: acc.input_tokens,
            output_tokens: acc.output_tokens,
            cost: if acc.has_cost { Some(acc.cost) } else { None },
            source: Some(acc.source),
        }
    }
}

fn add_usage(
    acc: &mut BTreeMap<String, UsageAcc>,
    key: &str,
    provider: &str,
    model: &str,
    adaptive_tier: Option<String>,
    input: i64,
    output: i64,
    cost: Option<f64>,
    source: &str,
) {
    let entry = acc.entry(key.to_string()).or_insert_with(|| UsageAcc {
        provider: provider.to_string(),
        model: model.to_string(),
        adaptive_tier: adaptive_tier.clone(),
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cost: 0.0,
        has_cost: false,
        source: source.to_string(),
    });
    entry.calls += 1;
    entry.input_tokens += input.max(0);
    entry.output_tokens += output.max(0);
    if let Some(cost) = cost {
        entry.cost += cost;
        entry.has_cost = true;
    }
}

#[derive(Default)]
struct EconomyAcc {
    actual: f64,
    regular: f64,
    complete: bool,
    saw_call: bool,
    baselines: BTreeMap<String, i64>,
}

impl EconomyAcc {
    fn observe(
        &mut self,
        call: &ProviderCallRecord,
        input: i64,
        output: i64,
        actual: Option<f64>,
        extra_rates: &BTreeMap<String, (f64, f64)>,
    ) {
        if !self.saw_call {
            self.complete = true;
            self.saw_call = true;
        }
        let Some(actual) = actual else {
            self.complete = false;
            return;
        };
        let Some(baseline) = call.baseline_model.as_deref() else {
            self.complete = false;
            return;
        };
        let Some(regular) = price_tokens(baseline, baseline, input, output, extra_rates) else {
            self.complete = false;
            return;
        };
        self.actual += actual;
        self.regular += regular;
        *self.baselines.entry(baseline.to_string()).or_insert(0) += input + output;
    }

    fn finish(self) -> (Option<f64>, Option<f64>, Option<f64>, Option<f64>, String) {
        if !self.saw_call || !self.complete || self.regular <= 0.0 {
            return (None, None, None, None, String::new());
        }
        let saved = (self.regular - self.actual).max(0.0);
        let ratio = saved / self.regular;
        let baseline = self
            .baselines
            .into_iter()
            .max_by_key(|(_, tokens)| *tokens)
            .map(|(model, _)| model)
            .unwrap_or_default();
        if ratio <= 0.0 {
            return (None, None, None, None, String::new());
        }
        (
            Some(self.actual),
            Some(self.regular),
            Some(saved),
            Some(ratio),
            baseline,
        )
    }
}

struct ParsedTuiUsage {
    agent: String,
    model: String,
    input_tokens: i64,
    output_tokens: i64,
    cost: Option<f64>,
    review: bool,
}

fn collect_tui_usage(steps: &[TrajectoryStep]) -> Vec<ParsedTuiUsage> {
    let mut out = Vec::new();
    for step in steps {
        let AgentAction::CallTools(calls) = &step.action else {
            continue;
        };
        let results = step.tool_results.as_deref().unwrap_or(&[]);
        for call in calls {
            if call.error.is_some() || !call.name.to_ascii_lowercase().contains("tui_agent") {
                continue;
            }
            let Some(result) = results.iter().find(|result| result.id == call.id) else {
                continue;
            };
            if result.is_error {
                continue;
            }
            let review = review_intent(&call.arguments.to_string());
            for mut usage in parse_tui_usage_json(&result.output) {
                usage.review = review;
                out.push(usage);
            }
        }
    }
    out
}

fn parse_tui_usage_json(output: &str) -> Vec<ParsedTuiUsage> {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(output) {
        return usage_from_value(&value);
    }
    // The harness tui_agent tools append a compact {"usage":[...]} object
    // after the human-readable reply. Scan from the end so that trailer wins.
    let mut search_end = output.len();
    while let Some(rel) = output[..search_end].rfind('{') {
        let tail = output[rel..].trim_end();
        if let Some(value) = json_value_prefix(tail) {
            let parsed = usage_from_value(&value);
            if !parsed.is_empty() {
                return parsed;
            }
        }
        if rel == 0 {
            break;
        }
        search_end = rel;
    }
    Vec::new()
}

fn json_value_prefix(text: &str) -> Option<serde_json::Value> {
    let mut deserializer = serde_json::Deserializer::from_str(text);
    serde::Deserialize::deserialize(&mut deserializer).ok()
}

fn usage_from_value(value: &serde_json::Value) -> Vec<ParsedTuiUsage> {
    let direct = usages_at(value);
    if !direct.is_empty() {
        return direct;
    }
    value
        .get("initial_turn")
        .or_else(|| value.get("initialTurn"))
        .map(usages_at)
        .unwrap_or_default()
}

fn usages_at(value: &serde_json::Value) -> Vec<ParsedTuiUsage> {
    let Some(usage) = value.get("usage") else {
        return Vec::new();
    };
    match usage {
        serde_json::Value::Array(items) => items.iter().filter_map(parse_tui_usage_value).collect(),
        other => parse_tui_usage_value(other).into_iter().collect(),
    }
}

fn parse_tui_usage_value(value: &serde_json::Value) -> Option<ParsedTuiUsage> {
    let agent = value
        .get("agent")
        .and_then(|v| v.as_str())
        .unwrap_or("tui")
        .to_string();
    let model = value
        .get("model")
        .and_then(|v| v.as_str())
        .filter(|model| !model.trim().is_empty())
        .unwrap_or(agent.as_str())
        .to_string();
    let input = json_i64(value, "inputTokens").or_else(|| json_i64(value, "input_tokens"))?;
    let output = json_i64(value, "outputTokens")
        .or_else(|| json_i64(value, "output_tokens"))
        .unwrap_or(0);
    if input <= 0 && output <= 0 {
        return None;
    }
    let cost = value
        .get("costUsd")
        .or_else(|| value.get("cost_usd"))
        .and_then(|v| v.as_f64())
        .filter(|cost| cost.is_finite() && *cost >= 0.0);
    Some(ParsedTuiUsage {
        agent,
        model,
        input_tokens: input,
        output_tokens: output,
        cost,
        review: false,
    })
}

fn json_i64(value: &serde_json::Value, key: &str) -> Option<i64> {
    value.get(key).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_u64().and_then(|n| i64::try_from(n).ok()))
            .or_else(|| v.as_f64().map(|n| n as i64))
    })
}

fn tui_role(agent: &str, review: bool) -> &'static str {
    let agent = agent.to_ascii_lowercase();
    if agent.contains("codex") {
        return ROLE_DESIGN;
    }
    if review && (agent.contains("grok") || agent.contains("agy")) {
        return ROLE_REVIEW;
    }
    if agent.contains("grok") || agent.contains("agy") {
        return ROLE_CODING;
    }
    ROLE_OTHER
}

fn call_tokens(call: &ProviderCallRecord) -> (i64, i64) {
    let usage = call.token_usage.as_ref();
    let input = usage.and_then(|usage| usage.input_tokens).unwrap_or(0) as i64;
    let output = usage.and_then(|usage| usage.output_tokens).unwrap_or(0) as i64;
    (input.max(0), output.max(0))
}

fn price_tokens(
    provider: &str,
    model: &str,
    input: i64,
    output: i64,
    extra_rates: &BTreeMap<String, (f64, f64)>,
) -> Option<f64> {
    if input <= 0 && output <= 0 {
        return None;
    }
    let (input_rate, output_rate) = extra_rates
        .get(model)
        .copied()
        .or_else(|| crate::public_prices::rate_per_million(provider, model))?;
    Some(crate::public_prices::tokens_cost(
        input,
        output,
        input_rate,
        output_rate,
    ))
}

fn flagship_from_tokens(input_tokens: i64, output_tokens: i64) -> Option<f64> {
    if input_tokens <= 0 && output_tokens <= 0 {
        return None;
    }
    Some(
        (input_tokens.max(0) as f64 * FLAGSHIP_INPUT_USD_PER_MILLION
            + output_tokens.max(0) as f64 * FLAGSHIP_OUTPUT_USD_PER_MILLION)
            / 1_000_000.0,
    )
}

/// Price this run's input and output tokens at the published flagship list price.
pub fn estimate_single_flagship_cost(
    _steps: &[TrajectoryStep],
    stats: &TaskProviderStats,
) -> Option<f64> {
    let input_tokens = stats.input_tokens.max(0) as f64;
    let output_tokens = stats.output_tokens.max(0) as f64;
    if input_tokens + output_tokens == 0.0 {
        return None;
    }
    Some(
        (input_tokens * FLAGSHIP_INPUT_USD_PER_MILLION
            + output_tokens * FLAGSHIP_OUTPUT_USD_PER_MILLION)
            / 1_000_000.0,
    )
}

/// Economy-tier routing versus the regular model those tokens would have used.
pub fn economy_headline(receipt: &CostQualityReceipt) -> Option<String> {
    let actual = receipt.economy_cost?;
    let regular = receipt.economy_regular_cost?;
    match receipt.economy_savings_ratio {
        Some(ratio) if ratio > 0.0 => Some(format!(
            "Economy route: ${actual:.2} vs Regular Est: ${regular:.2} — Saved {:.0}%",
            ratio * 100.0
        )),
        _ => None,
    }
}

pub fn model_usage_label(line: &ModelUsageLine) -> String {
    match &line.adaptive_tier {
        Some(tier) => format!("{}:{}:{}", line.provider, tier, line.model),
        None => format!("{}:{}", line.provider, line.model),
    }
}

fn format_model_usage(line: &ModelUsageLine) -> String {
    let cost = match line.cost {
        Some(cost) => format!("${cost:.2}"),
        None => "n/a".to_string(),
    };
    let via = if line.source.as_deref() == Some("tui") {
        " · tui"
    } else {
        ""
    };
    format!(
        "`{}`: {} in / {} out · {cost}{via}",
        model_usage_label(line),
        format_tokens(line.input_tokens),
        format_tokens(line.output_tokens),
    )
}

fn format_tokens(n: i64) -> String {
    let negative = n < 0;
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    if negative {
        format!("-{out}")
    } else {
        out
    }
}

/// Share line. Present whenever both sides of the comparison exist.
/// `Saved N%` is included only when the run actually cost less.
pub fn savings_headline(receipt: &CostQualityReceipt) -> Option<String> {
    let total = receipt.total_cost?;
    let flagship = receipt.single_flagship_cost?;
    match receipt.savings_ratio {
        Some(ratio) if ratio > 0.0 => Some(format!(
            "Total: ${:.2} vs Single-Flagship Est: ${:.2} — Saved {:.0}%",
            total,
            flagship,
            ratio * 100.0
        )),
        _ => Some(format!(
            "Total: ${:.2} vs Single-Flagship Est: ${:.2}",
            total, flagship
        )),
    }
}

fn role_label(role: &str) -> &str {
    match role {
        ROLE_SCHEDULER => "Scheduler",
        ROLE_DESIGN => "Design",
        ROLE_CODING => "Coding",
        ROLE_REVIEW => "Review",
        ROLE_OTHER => "Other",
        other => other,
    }
}

/// Roles in scoreboard order. When any named seat was billed, the missing
/// seats are shown at $0 so the card reads scheduler vs design vs coding vs review.
pub fn role_rows(receipt: &CostQualityReceipt) -> Vec<(String, f64)> {
    let any_named = NAMED_ROLES
        .iter()
        .any(|role| receipt.role_costs.contains_key(*role));
    if !any_named {
        return receipt
            .role_costs
            .iter()
            .map(|(role, cost)| (role.clone(), *cost))
            .collect();
    }
    let mut rows = NAMED_ROLES
        .iter()
        .map(|role| {
            (
                (*role).to_string(),
                receipt.role_costs.get(*role).copied().unwrap_or(0.0),
            )
        })
        .collect::<Vec<_>>();
    if let Some(cost) = receipt.role_costs.get(ROLE_OTHER) {
        rows.push((ROLE_OTHER.to_string(), *cost));
    }
    rows
}

/// Render the receipt as a compact, copy-friendly Markdown block.
pub fn render_markdown(receipt: &CostQualityReceipt) -> String {
    let mut out = String::new();
    out.push_str("## 🧾 Task Settlement Receipt\n\n");

    out.push_str(&format!("- **Status**: {:?}\n", receipt.status));
    out.push_str(&format!(
        "- **Duration**: {}\n",
        format_duration(receipt.duration_ms)
    ));
    out.push_str(&format!(
        "- **Steps / Tools**: {} steps / {} tool calls\n",
        receipt.step_count, receipt.tool_calls_count
    ));
    out.push_str(&format!(
        "- **Files modified**: {}\n",
        files_changed_count(receipt)
    ));
    out.push_str(&format!("- **Commits**: {}\n", receipt.commit_count));
    match receipt.test_pass_rate {
        Some(rate) => {
            out.push_str(&format!("- **Tests**: {:.0}% pass\n", rate * 100.0));
            if let Some(summary) = &receipt.test_summary {
                out.push_str(&format!("  `{summary}`\n"));
            }
        }
        None => out.push_str("- **Tests**: not run\n"),
    }

    out.push('\n');

    if let Some(total) = receipt.total_cost {
        out.push_str(&format!("**Total cost**: ${total:.2}\n\n"));
    } else {
        out.push_str("**Total cost**: unavailable (model pricing not configured)\n\n");
    }

    let roles = role_rows(receipt);
    if !roles.is_empty() {
        out.push_str("**Cost by role**\n\n");
        for (role, cost) in &roles {
            out.push_str(&format!("- {}: ${cost:.2}\n", role_label(role)));
        }
        out.push('\n');
    }

    if !receipt.model_usage.is_empty() {
        out.push_str("**Tokens by model**\n\n");
        for line in &receipt.model_usage {
            out.push_str(&format!("- {}\n", format_model_usage(line)));
        }
        out.push('\n');
    } else if !receipt.model_costs.is_empty() {
        out.push_str("**Cost by model**\n\n");
        for (model, cost) in &receipt.model_costs {
            out.push_str(&format!("- `{model}`: ${cost:.2}\n"));
        }
        out.push('\n');
    }

    if let Some(headline) = economy_headline(receipt) {
        out.push_str(&format!("> 🪙 **{headline}**\n"));
        if !receipt.economy_baseline_model.is_empty() {
            out.push_str(&format!(
                "> Regular model `{}`\n",
                receipt.economy_baseline_model
            ));
        }
    }

    if let Some(headline) = savings_headline(receipt) {
        out.push_str(&format!("> 💰 **{headline}**\n"));
        if !receipt.flagship_model.is_empty() {
            out.push_str(&format!(
                "> Baseline `{model}` at ${input:.0} / ${output:.0} per 1M tokens\n",
                model = receipt.flagship_model,
                input = FLAGSHIP_INPUT_USD_PER_MILLION,
                output = FLAGSHIP_OUTPUT_USD_PER_MILLION,
            ));
        }
    }

    out
}

const CARD_INNER: usize = 62;

/// Box-drawing card for the CLI. Same numbers as [`render_markdown`].
pub fn render_terminal(receipt: &CostQualityReceipt) -> String {
    let mut out = String::new();
    let rule = "─".repeat(CARD_INNER + 2);
    out.push_str(&format!("╭{rule}╮\n"));
    out.push_str(&split_row(
        "Task Settlement Receipt",
        &format!("{:?}", receipt.status),
    ));
    out.push_str(&row(&receipt.task_id));
    out.push_str(&row(""));
    out.push_str(&row(&format!(
        "{}   ·   {} files   ·   {} commits   ·   {}",
        format_duration(receipt.duration_ms),
        files_changed_count(receipt),
        receipt.commit_count,
        test_label(receipt),
    )));
    out.push_str(&row(""));
    for (role, cost) in role_rows(receipt) {
        out.push_str(&split_row(&role_label(&role), &format!("${cost:.2}")));
    }
    let shown = receipt.model_usage.iter().take(4);
    let mut any_model = false;
    for line in shown {
        if !any_model {
            out.push_str(&row(""));
            any_model = true;
        }
        let cost = match line.cost {
            Some(cost) => format!("${cost:.2}"),
            None => "n/a".to_string(),
        };
        let mut label = model_usage_label(line);
        if line.source.as_deref() == Some("tui") {
            label.push_str(" tui");
        }
        out.push_str(&split_row(&label, &cost));
        out.push_str(&row(&format!(
            "{} in / {} out",
            format_tokens(line.input_tokens),
            format_tokens(line.output_tokens),
        )));
    }
    if let Some(headline) = economy_headline(receipt) {
        out.push_str(&row(""));
        out.push_str(&row(&headline));
    }
    if let Some(headline) = savings_headline(receipt) {
        out.push_str(&row(""));
        out.push_str(&row(&headline));
        if !receipt.flagship_model.is_empty() {
            out.push_str(&row(&format!(
                "Baseline {}  ·  ${:.0} in / ${:.0} out per 1M",
                receipt.flagship_model,
                FLAGSHIP_INPUT_USD_PER_MILLION,
                FLAGSHIP_OUTPUT_USD_PER_MILLION
            )));
        }
    } else if receipt.total_cost.is_none() {
        out.push_str(&row(""));
        out.push_str(&row("Total cost unavailable"));
    }
    out.push_str(&format!("╰{rule}╯\n"));
    out
}

fn test_label(receipt: &CostQualityReceipt) -> String {
    match receipt.test_pass_rate {
        Some(rate) => format!("tests {:.0}%", rate * 100.0),
        None => "tests not run".to_string(),
    }
}

fn row(text: &str) -> String {
    format!("│ {} │\n", fit(text, CARD_INNER))
}

fn split_row(left: &str, right: &str) -> String {
    let right_len = right.chars().count();
    if right_len + 1 >= CARD_INNER {
        return row(right);
    }
    let left_fit = fit(left, CARD_INNER - right_len - 1);
    format!("│ {left_fit} {right} │\n")
}

fn fit(text: &str, width: usize) -> String {
    let count = text.chars().count();
    if count <= width {
        format!("{text}{}", " ".repeat(width - count))
    } else if width <= 1 {
        "…".repeat(width)
    } else {
        let truncated: String = text.chars().take(width - 1).collect();
        format!("{truncated}…")
    }
}

pub fn format_duration(ms: u128) -> String {
    let secs = ms as f64 / 1000.0;
    if secs < 60.0 {
        format!("{secs:.1}s")
    } else {
        let mins = secs / 60.0;
        if mins < 60.0 {
            format!("{mins:.1}m")
        } else {
            let hours = mins / 60.0;
            format!("{hours:.1}h")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telemetry::{TokenUsageSummary, TrajectoryStep};
    use chrono::Utc;
    use serde_json::json;

    fn call(provider: &str, model: &str, cost: f64, input: i32, output: i32) -> ProviderCallRecord {
        ProviderCallRecord {
            provider: provider.to_string(),
            model: model.to_string(),
            latency_ms: 100,
            success: true,
            error: None,
            token_usage: Some(TokenUsageSummary {
                input_tokens: Some(input),
                output_tokens: Some(output),
                total_tokens: Some(input + output),
            }),
            cost: Some(cost),
            retry_attempt: None,
            retry_reason: None,
            is_secondary: None,
            network_timing: None,
            adaptive_tier: None,
            baseline_model: None,
        }
    }

    fn step(action: serde_json::Value, calls: Vec<ProviderCallRecord>) -> TrajectoryStep {
        TrajectoryStep {
            step_number: 1,
            timestamp: Utc::now(),
            action: serde_json::from_value(action).unwrap(),
            tool_results: None,
            duration_ms: 100,
            token_usage: None,
            llm_request: None,
            llm_response: None,
            judgments: None,
            provider_calls: Some(calls),
        }
    }

    #[test]
    fn parse_test_pass_rate_ok() {
        assert_eq!(
            parse_test_pass_rate("test result: ok. 42 passed; 3 failed; 0 ignored"),
            Some(42.0 / 45.0)
        );
        assert_eq!(
            parse_test_pass_rate("test result: FAILED. 5 passed; 1 failed"),
            Some(5.0 / 6.0)
        );
        assert_eq!(parse_test_pass_rate("nothing here"), None);
    }

    #[test]
    fn flagship_baseline_prices_tokens_at_list_price() {
        // 253_333 * $15 + 50_000 * $120 = $9.799995, which prints as $9.80.
        let action = json!({"CallTools": []});
        let steps = vec![step(
            action,
            vec![call("deepseek", "deepseek-chat", 1.15, 253_333, 50_000)],
        )];
        let stats = TaskProviderStats::from_steps(&steps, Some("goose"));
        let receipt = build_receipt(
            "overnight",
            RunStatus::Success,
            754_000,
            1,
            0,
            &steps,
            Some(&stats),
            &[],
        );
        let flagship = receipt.single_flagship_cost.unwrap();
        assert!((flagship - 9.8).abs() < 0.001, "flagship was {flagship}");
        assert_eq!(receipt.flagship_model, FLAGSHIP_BASELINE_MODEL);
        assert!((receipt.total_cost.unwrap() - 1.15).abs() < 1e-9);
        let headline = savings_headline(&receipt).unwrap();
        assert_eq!(
            headline,
            "Total: $1.15 vs Single-Flagship Est: $9.80 — Saved 88%"
        );
        let md = render_markdown(&receipt);
        assert!(md.contains(&headline), "{md}");
        assert!(md.contains("- Scheduler: $1.15"), "{md}");
        assert!(md.contains("- Design: $0.00"), "{md}");
        assert!(md.contains("- Coding: $0.00"), "{md}");
        assert!(md.contains("- Review: $0.00"), "{md}");
        let card = render_terminal(&receipt);
        assert!(card.contains(&headline), "{card}");
        assert!(card.starts_with('╭'), "{card}");
    }

    #[test]
    fn small_call_does_not_invent_a_flagship_rate() {
        // The old estimator treated the whole $1 as both the input rate and
        // the output rate. List price for these tokens is $0.075.
        let action = json!({"CallTools": []});
        let steps = vec![step(action, vec![call("openai", "gpt-4o", 1.0, 1000, 500)])];
        let stats = TaskProviderStats::from_steps(&steps, Some("goose"));
        let receipt = build_receipt(
            "t1",
            RunStatus::Success,
            12_000,
            1,
            0,
            &steps,
            Some(&stats),
            &[],
        );
        let flagship = receipt.single_flagship_cost.unwrap();
        assert!((flagship - 0.075).abs() < 1e-9, "flagship was {flagship}");
        assert_eq!(receipt.savings, Some(0.0));
        let md = render_markdown(&receipt);
        assert!(md.contains("Single-Flagship Est"), "{md}");
        assert!(!md.contains("Saved"), "{md}");
    }

    #[test]
    fn receipt_serializes_with_camel_case_keys_for_hub() {
        let action = json!({"CallTools": []});
        let steps = vec![step(
            action,
            vec![call("deepseek", "deepseek-chat", 1.15, 253_333, 50_000)],
        )];
        let stats = TaskProviderStats::from_steps(&steps, Some("goose"));
        let receipt = build_receipt(
            "t1",
            RunStatus::Success,
            12_000,
            1,
            0,
            &steps,
            Some(&stats),
            &[],
        );

        let json = serde_json::to_value(&receipt).unwrap();
        let obj = json.as_object().unwrap();
        for key in [
            "taskId",
            "status",
            "durationMs",
            "stepCount",
            "toolCallsCount",
            "filesModified",
            "filesChanged",
            "commitCount",
            "roleCosts",
            "modelCosts",
            "totalCost",
            "singleFlagshipCost",
            "flagshipModel",
            "savings",
            "savingsRatio",
        ] {
            assert!(obj.contains_key(key), "missing hub key `{key}` in {json}");
        }
        assert_eq!(obj["status"], serde_json::json!("Success"));
        assert_eq!(obj["flagshipModel"], "gpt-5-pro");
        assert!(obj["totalCost"].is_number());
    }

    #[test]
    fn role_inference_scheduler_design_and_review() {
        let design = call("openai", "gpt-5.3-codex", 1.0, 100, 50);
        let econ = ProviderCallRecord {
            adaptive_tier: Some("economy".to_string()),
            ..call("openai", "gpt-4o-mini", 0.2, 100, 50)
        };
        let review = call("xai", "grok-4", 0.4, 100, 50);
        let idle = json!({"CallTools": []});
        let review_action = json!({
            "CallTools": [{
                "id": "r1",
                "name": "tui_agent",
                "arguments": {"agent": "grok", "prompt": "review the diff and leave comments"}
            }]
        });
        assert_eq!(
            infer_role(&design, &serde_json::from_value(idle.clone()).unwrap()),
            ROLE_DESIGN
        );
        assert_eq!(
            infer_role(&econ, &serde_json::from_value(idle).unwrap()),
            ROLE_SCHEDULER
        );
        assert_eq!(
            infer_role(&review, &serde_json::from_value(review_action).unwrap()),
            ROLE_REVIEW
        );
    }

    #[test]
    fn collect_work_stats_finds_files_commits_tests_and_diff_stat() {
        let action = json!({
            "CallTools": [
                {"id": "c1", "name": "write_file", "arguments": {"path": "src/main.rs"}},
                {"id": "c2", "name": "shell", "arguments": {"command": "git commit -m x"}},
                {"id": "c3", "name": "shell", "arguments": {"command": "git diff --stat"}}
            ]
        });
        let mut s = step(action, vec![]);
        s.tool_results = Some(vec![
            serde_json::from_value(json!({
                "id": "c2",
                "name": "shell",
                "output": "test result: ok. 3 passed; 1 failed",
                "is_error": false
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "id": "c3",
                "name": "shell",
                "output": " src/a.rs | 2 +-\n src/b.rs | 4 +\n 4 files changed, 10 insertions(+)",
                "is_error": false
            }))
            .unwrap(),
        ]);
        let (files, commits, rate, _, diff_files) = collect_work_stats(&[s.clone()]);
        assert!(files.contains(&"src/main.rs".to_string()));
        assert_eq!(commits, 1);
        assert_eq!(rate, Some(0.75));
        assert_eq!(diff_files, 4);
        let receipt = build_receipt("t1", RunStatus::Success, 1_000, 1, 3, &[s], None, &[]);
        assert_eq!(files_changed_count(&receipt), 4);
    }

    #[test]
    fn economy_route_prices_the_regular_model_it_skipped() {
        let mut econ = call("adaptive", "gpt-4o-mini", 0.15, 1_000_000, 0);
        econ.adaptive_tier = Some("economy".to_string());
        econ.baseline_model = Some("sibling-regular".to_string());
        let steps = vec![step(json!({"CallTools": []}), vec![econ])];
        let stats = TaskProviderStats::from_steps(&steps, Some("adaptive"));
        let mut rates = BTreeMap::new();
        rates.insert("sibling-regular".to_string(), (2.5, 10.0));
        let receipt = build_receipt_with_rates(
            "overnight",
            RunStatus::Success,
            60_000,
            1,
            0,
            &steps,
            Some(&stats),
            &[],
            &rates,
        );
        let headline = economy_headline(&receipt).unwrap();
        assert_eq!(
            headline,
            "Economy route: $0.15 vs Regular Est: $2.50 — Saved 94%"
        );
        assert_eq!(receipt.economy_baseline_model, "sibling-regular");
        let md = render_markdown(&receipt);
        assert!(md.contains("1,000,000 in / 0 out"), "{md}");
        assert!(md.contains(&headline), "{md}");
        let card = render_terminal(&receipt);
        assert!(card.contains(&headline), "{card}");
    }

    #[test]
    fn tui_agent_tokens_join_the_model_breakdown() {
        let action = json!({
            "CallTools": [{
                "id": "t1",
                "name": "tui_agent",
                "arguments": {"agent": "codex", "prompt": "design the receipt card"}
            }]
        });
        let mut step = step(
            action,
            vec![call("deepseek", "deepseek-chat", 0.10, 1_000, 100)],
        );
        step.tool_results = Some(vec![serde_json::from_value(json!({
            "id": "t1",
            "name": "tui_agent",
            "output": "{\"usage\":[{\"agent\":\"codex\",\"model\":\"gpt-5.3-codex\",\"inputTokens\":80000,\"outputTokens\":2000,\"costUsd\":0.40}]}",
            "is_error": false
        }))
        .unwrap()]);
        let steps = vec![step];
        let stats = TaskProviderStats::from_steps(&steps, Some("deepseek"));
        let receipt = build_receipt(
            "tui-task",
            RunStatus::Success,
            30_000,
            1,
            1,
            &steps,
            Some(&stats),
            &[],
        );
        assert!((receipt.total_cost.unwrap() - 0.50).abs() < 1e-9);
        assert!((receipt.role_costs["design"] - 0.40).abs() < 1e-9);
        let tui = receipt
            .model_usage
            .iter()
            .find(|line| line.model == "gpt-5.3-codex")
            .unwrap();
        assert_eq!(tui.input_tokens, 80_000);
        assert_eq!(tui.output_tokens, 2_000);
        assert_eq!(tui.source.as_deref(), Some("tui"));
        let provider_only = flagship_from_tokens(1_000, 100).unwrap();
        assert!(receipt.single_flagship_cost.unwrap() > provider_only + 1.0);
        let md = render_markdown(&receipt);
        assert!(md.contains("80,000 in / 2,000 out · $0.40 · tui"), "{md}");
    }

    #[test]
    fn tui_usage_trailer_and_nested_turn_are_counted() {
        let text = "Session: codex_1\nState: idle_prompt\nResponse:\ndesigned it\n\n{\"usage\":[{\"agent\":\"codex\",\"model\":\"gpt-5.3-codex\",\"inputTokens\":80,\"outputTokens\":8,\"costUsd\":0.02}]}";
        let nested = r#"{"session_id":"codex_1","initial_turn":{"usage":[{"agent":"grok","model":"grok-4.7","inputTokens":40,"outputTokens":4}]}}"#;
        let action = json!({
            "CallTools": [
                {"id": "t1", "name": "tui_agent", "arguments": {"agent": "codex", "prompt": "design"}},
                {"id": "t2", "name": "tui_agent_start", "arguments": {"agent": "grok", "prompt": "code"}}
            ]
        });
        let mut step = step(action, vec![]);
        step.tool_results = Some(vec![
            serde_json::from_value(json!({
                "id": "t1",
                "name": "tui_agent",
                "output": text,
                "is_error": false
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "id": "t2",
                "name": "tui_agent_start",
                "output": nested,
                "is_error": false
            }))
            .unwrap(),
        ]);
        let receipt = build_receipt(
            "embedded",
            RunStatus::Success,
            1_000,
            1,
            2,
            &[step],
            None,
            &[],
        );
        let codex = receipt
            .model_usage
            .iter()
            .find(|line| line.model == "gpt-5.3-codex")
            .unwrap();
        assert_eq!(codex.input_tokens, 80);
        assert_eq!(codex.source.as_deref(), Some("tui"));
        let grok = receipt
            .model_usage
            .iter()
            .find(|line| line.model == "grok-4.7")
            .unwrap();
        assert_eq!(grok.input_tokens, 40);
        assert_eq!(grok.output_tokens, 4);
    }
}
