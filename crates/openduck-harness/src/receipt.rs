//! Cost & Quality Receipt — the shareable "task settlement report".
//!
//! Rendered at the end of every task run (CLI terminal, Web Hub, PDF export)
//! from data that already exists in the trajectory: token usage, provider
//! calls with per-call cost, test output, modified files, and subtask
//! outcomes. This module is the single source of truth for the receipt
//! layout so every surface shows the same numbers.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::eval::subtask::SubtaskOutcome;
use crate::policy::AgentAction;
use crate::telemetry::{ProviderCallRecord, TaskProviderStats, TrajectoryStep};
use crate::types::RunStatus;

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
    pub commit_count: usize,
    pub test_pass_rate: Option<f64>,
    pub test_summary: Option<String>,
    pub total_cost: Option<f64>,
    /// Cost attributed to each role (scheduler / design / coding / review).
    pub role_costs: BTreeMap<String, f64>,
    /// Estimated cost if the whole task had used one flagship model.
    pub single_flagship_cost: Option<f64>,
    /// money saved vs. single-flagship baseline (flagship - total).
    pub savings: Option<f64>,
    /// savings expressed as a fraction (0.0 - 1.0) of the flagship baseline.
    pub savings_ratio: Option<f64>,
    /// Per-model cost detail, keyed by provider:model.
    pub model_costs: BTreeMap<String, f64>,
}

/// Role labels used in the per-role cost breakdown. Kept as plain strings so
/// the receipt stays serializable without a enum/crate dependency; UI
/// surfaces may localize these labels.
pub const ROLE_SCHEDULER: &str = "scheduler";
pub const ROLE_DESIGN: &str = "design";
pub const ROLE_CODING: &str = "coding";
pub const ROLE_REVIEW: &str = "review";
pub const ROLE_OTHER: &str = "other";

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

/// Collect modified files, commit count and test results from a trajectory.
/// Mirrors the heuristics used by `eval::progress_summary` so receipts and
/// continuation summaries agree on what counts as a modification.
pub fn collect_work_stats(
    steps: &[TrajectoryStep],
) -> (Vec<String>, usize, Option<f64>, Option<String>) {
    let mut files: Vec<String> = Vec::new();
    let mut commits: usize = 0;
    let mut test_lines: Vec<(usize, String)> = Vec::new();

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
                    for path in extract_write_paths_from_shell(cmd) {
                        if !is_scratch_or_note_path(&path) {
                            push_unique(&mut files, path);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let (pass_rate, summary) = if let Some((_, last_line)) = test_lines.last() {
        (parse_test_pass_rate(last_line), Some(last_line.clone()))
    } else {
        (None, None)
    };

    (files, commits, pass_rate, summary)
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

/// Attribute a provider call to a role. Role inference is intentionally
/// conservative: it relies on the adaptive tier / provider model naming and
/// on the surrounding action type. When no signal is present the call is
/// bucketed under "other".
pub fn infer_role(call: &ProviderCallRecord, action: &AgentAction) -> &'static str {
    let model = call.model.to_ascii_lowercase();
    let is_modifying = is_modifying_action(action);
    // Scheduler: cheap orchestrator models (economy tier) driving task
    // decomposition, or models named after schedulers.
    if !is_modifying
        && (call.adaptive_tier.as_deref() == Some("economy") || looks_like_scheduler_model(&model))
    {
        return ROLE_SCHEDULER;
    }
    // Design / architecture models (flagship tier or dedicated design names).
    if !is_modifying && looks_like_design_model(&model) {
        return ROLE_DESIGN;
    }
    if is_modifying {
        return ROLE_CODING;
    }
    ROLE_OTHER
}

fn looks_like_design_model(model: &str) -> bool {
    model.contains("sonnet")
        || model.contains("opus")
        || model.contains("o1")
        || model.contains("o3")
        || model.contains("o4")
        || model.contains("gpt-4")
        || model.contains("gpt-5")
        || model.contains("gemini-2.5-pro")
        || model.contains("claude-3-7")
        || model.contains("claude-sonnet")
}

fn looks_like_scheduler_model(model: &str) -> bool {
    model.contains("haiku")
        || model.contains("mini")
        || model.contains("flash")
        || model.contains("grok-3-fast")
        || model.contains("grok-4-fast")
        || model.contains("llama-3.3-70b")
        || model.contains("qwen")
        || model.contains("deepseek")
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
    let (files, commits, pass_rate, test_summary) = collect_work_stats(steps);

    // Subtask outcomes provide a more accurate modified-file list when
    // present (each subtask records exactly which files it changed).
    let mut all_files = files;
    for outcome in completed_subtasks {
        for f in &outcome.modified_files {
            push_unique(&mut all_files, f.clone());
        }
    }

    let stats = provider_stats
        .cloned()
        .unwrap_or_else(|| TaskProviderStats::from_steps(steps, None));

    let total_cost = stats.total_cost.or_else(|| {
        // Aggregate per-step provider calls if the stats object carries no cost.
        let mut sum = 0.0;
        let mut any = false;
        for step in steps {
            if let Some(calls) = &step.provider_calls {
                for call in calls {
                    if let Some(c) = call.cost {
                        sum += c;
                        any = true;
                    }
                }
            }
        }
        if any {
            Some(sum)
        } else {
            None
        }
    });

    // Per-model cost breakdown (use the same model key convention as
    // TaskProviderStats::by_model).
    let mut model_costs: BTreeMap<String, f64> = BTreeMap::new();
    for step in steps {
        if let Some(calls) = &step.provider_calls {
            for call in calls {
                if let Some(c) = call.cost {
                    *model_costs.entry(model_key(call)).or_insert(0.0) += c;
                }
            }
        }
    }

    // Per-role cost breakdown.
    let mut role_costs: BTreeMap<String, f64> = BTreeMap::new();
    for step in steps {
        if let Some(calls) = &step.provider_calls {
            for call in calls {
                if let Some(c) = call.cost {
                    let role = infer_role(call, &step.action);
                    *role_costs.entry(role.to_string()).or_insert(0.0) += c;
                }
            }
        }
    }
    if role_costs.is_empty() {
        if let Some(cost) = total_cost {
            role_costs.insert(ROLE_OTHER.to_string(), cost);
        }
    }

    // Single-flagship baseline: estimate the same token volume at flagship
    // prices. Use the flagship rate of the most expensive model actually
    // used, falling back to a conservative $15/M input $60/M output.
    let flagship_cost = estimate_single_flagship_cost(steps, &stats);

    let savings = match (total_cost, flagship_cost) {
        (Some(total), Some(flagship)) => Some((flagship - total).max(0.0)),
        _ => None,
    };
    let savings_ratio = match (savings, flagship_cost) {
        (Some(s), Some(f)) if f > 0.0 => Some(s / f),
        _ => None,
    };

    CostQualityReceipt {
        task_id: task_id.to_string(),
        status,
        duration_ms,
        step_count,
        tool_calls_count,
        files_modified: all_files,
        commit_count: commits,
        test_pass_rate: pass_rate,
        test_summary,
        total_cost,
        role_costs,
        single_flagship_cost: flagship_cost,
        savings,
        savings_ratio,
        model_costs,
    }
}

/// Estimate what the task would have cost if every call had been made with a
/// single flagship model (per-token price = flagship rate of the priciest
/// model actually used, else $15/M input / $60/M output).
pub fn estimate_single_flagship_cost(
    steps: &[TrajectoryStep],
    stats: &TaskProviderStats,
) -> Option<f64> {
    let input_tokens = stats.input_tokens.max(0) as f64;
    let output_tokens = stats.output_tokens.max(0) as f64;
    if input_tokens + output_tokens == 0.0 {
        return None;
    }

    // Find the highest input price among calls we have cost data for.
    let mut flagship_input_rate: f64 = 15.0; // $/M tokens
    let mut flagship_output_rate: f64 = 60.0;
    for step in steps {
        if let Some(calls) = &step.provider_calls {
            for call in calls {
                if let Some(cost) = call.cost {
                    let usage = call.token_usage.as_ref();
                    let inp = usage.and_then(|u| u.input_tokens).unwrap_or(0).max(0) as f64;
                    let out = usage.and_then(|u| u.output_tokens).unwrap_or(0).max(0) as f64;
                    if inp + out > 0.0 {
                        let per_m_input = cost / (inp / 1_000_000.0);
                        let per_m_output = cost / (out / 1_000_000.0);
                        flagship_input_rate = flagship_input_rate.max(per_m_input);
                        flagship_output_rate = flagship_output_rate.max(per_m_output);
                    }
                }
            }
        }
    }

    Some((input_tokens * flagship_input_rate + output_tokens * flagship_output_rate) / 1_000_000.0)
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
        receipt.files_modified.len()
    ));
    out.push_str(&format!("- **Commits**: {}\n", receipt.commit_count));
    match receipt.test_pass_rate {
        Some(rate) => {
            out.push_str(&format!("- **Tests**: {:.0}% pass\n", rate * 100.0));
            if let Some(summary) = &receipt.test_summary {
                out.push_str(&format!("  `{}`\n", summary));
            }
        }
        None => out.push_str("- **Tests**: not run\n"),
    }

    out.push('\n');

    if let Some(total) = receipt.total_cost {
        out.push_str(&format!("**Total cost**: ${:.2}\n\n", total));
    } else {
        out.push_str("**Total cost**: unavailable (model pricing not configured)\n\n");
    }

    if !receipt.role_costs.is_empty() {
        out.push_str("**Cost by role**\n\n");
        for (role, cost) in &receipt.role_costs {
            out.push_str(&format!("- {}: ${:.2}\n", role, cost));
        }
        out.push('\n');
    }

    if !receipt.model_costs.is_empty() {
        out.push_str("**Cost by model**\n\n");
        for (model, cost) in &receipt.model_costs {
            out.push_str(&format!("- `{}`: ${:.2}\n", model, cost));
        }
        out.push('\n');
    }

    match (
        receipt.total_cost,
        receipt.single_flagship_cost,
        receipt.savings_ratio,
    ) {
        (Some(total), Some(flagship), Some(ratio)) => {
            out.push_str(&format!(
                "> 💰 **Total: ${:.2} vs Single-Flagship Est: ${:.2} — Saved {:.0}%**\n",
                total,
                flagship,
                ratio * 100.0
            ));
        }
        (Some(total), Some(flagship), None) => {
            out.push_str(&format!(
                "> 💰 **Total: ${:.2} vs Single-Flagship Est: ${:.2}**\n",
                total, flagship
            ));
        }
        _ => {}
    }

    out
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
    fn receipt_markdown_has_savings_line() {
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
        let md = render_markdown(&receipt);
        assert!(
            md.contains("Saved"),
            "markdown should contain savings line: {md}"
        );
        assert!(
            md.contains("Total cost"),
            "markdown should contain total cost"
        );
    }

    #[test]
    fn receipt_serializes_with_camel_case_keys_for_hub() {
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

        let json = serde_json::to_value(&receipt).unwrap();
        let obj = json.as_object().unwrap();
        for key in [
            "taskId",
            "status",
            "durationMs",
            "stepCount",
            "toolCallsCount",
            "filesModified",
            "commitCount",
            "roleCosts",
            "modelCosts",
            "totalCost",
            "singleFlagshipCost",
            "savings",
            "savingsRatio",
        ] {
            assert!(obj.contains_key(key), "missing hub key `{key}` in {json}");
        }
        assert_eq!(obj["status"], serde_json::json!("Success"));
        assert!(obj["totalCost"].is_number());
    }

    #[test]
    fn role_inference_scheduler_vs_design() {
        let design = call("anthropic", "claude-sonnet-4-5", 1.0, 100, 50);
        let econ = ProviderCallRecord {
            adaptive_tier: Some("economy".to_string()),
            ..call("openai", "gpt-4o-mini", 0.2, 100, 50)
        };
        let action = json!({"CallTools": []});
        assert_eq!(
            infer_role(&design, &serde_json::from_value(action.clone()).unwrap()),
            ROLE_DESIGN
        );
        assert_eq!(
            infer_role(&econ, &serde_json::from_value(action).unwrap()),
            ROLE_SCHEDULER
        );
    }

    #[test]
    fn collect_work_stats_finds_files_commits_tests() {
        let action = json!({
            "CallTools": [
                {"id": "c1", "name": "write_file", "arguments": {"path": "src/main.rs"}},
                {"id": "c2", "name": "shell", "arguments": {"command": "git commit -m x"}}
            ]
        });
        // We won't simulate tool_results here; files detection works from args.
        let mut s = step(action, vec![]);
        s.tool_results = Some(vec![serde_json::from_value(json!({
            "id": "c2",
            "name": "shell",
            "output": "test result: ok. 3 passed; 1 failed",
            "is_error": false
        }))
        .unwrap()]);
        let (files, commits, rate, _) = collect_work_stats(&[s]);
        assert!(files.contains(&"src/main.rs".to_string()));
        assert_eq!(commits, 1);
        assert_eq!(rate, Some(0.75));
    }
}
