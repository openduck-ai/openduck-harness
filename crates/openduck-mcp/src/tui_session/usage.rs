//! Token usage observed from a TUI agent session's own logs.
//!
//! Codex writes `last_token_usage` on `token_count` events. Grok writes
//! cumulative totals in `usage.json` (`costUsdTicks` is 10^10 ticks per USD).
//! Agy writes `input_tokens` / `output_tokens` on MODEL transcript lines.
//! The cursor is primed at the current end of those files so an older session
//! is not billed again. A file that does not belong to this session's cwd or
//! resume id is ignored.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use rmcp::schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::profiles::agy::AgyTuiProfile;
use super::profiles::AgentCliKind;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TuiTokenUsage {
    pub agent: String,
    pub model: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
struct ModelTotals {
    input_tokens: i64,
    output_tokens: i64,
    cached_input_tokens: i64,
    cost_ticks: i64,
}

#[derive(Debug, Clone, Default)]
pub struct TuiUsageCursor {
    pub primed: bool,
    pub byte_offset: u64,
    models: BTreeMap<String, ModelTotals>,
}

pub fn prime(
    kind: AgentCliKind,
    cwd: &Path,
    resume_id: Option<&str>,
    _model_hint: Option<&str>,
    cursor: &mut TuiUsageCursor,
) {
    cursor.primed = true;
    match kind {
        AgentCliKind::Codex => {
            if let Some(path) =
                codex_home().and_then(|home| find_codex_rollout(&home, cwd, resume_id))
            {
                cursor.byte_offset = file_len(&path);
            }
        }
        AgentCliKind::Grok => {
            if let Some(path) = grok_home().and_then(|home| find_grok_usage(&home, cwd, resume_id))
            {
                if let Some(models) = read_grok_models(&path) {
                    cursor.models = models;
                }
            }
        }
        AgentCliKind::Agy => {
            if let Some(path) = AgyTuiProfile::locate_transcript_file(cwd, resume_id) {
                cursor.byte_offset = file_len(&path);
            }
        }
        AgentCliKind::Claude | AgentCliKind::Custom => {}
    }
}

pub fn pull(
    kind: AgentCliKind,
    cwd: &Path,
    resume_id: Option<&str>,
    model_hint: Option<&str>,
    cursor: &mut TuiUsageCursor,
) -> Vec<TuiTokenUsage> {
    let usage = match kind {
        AgentCliKind::Codex => codex_home()
            .and_then(|home| pull_codex(&home, cwd, resume_id, model_hint, cursor))
            .unwrap_or_default(),
        AgentCliKind::Grok => grok_home()
            .and_then(|home| pull_grok(&home, cwd, resume_id, cursor))
            .unwrap_or_default(),
        AgentCliKind::Agy => pull_agy(cwd, resume_id, cursor),
        AgentCliKind::Claude | AgentCliKind::Custom => Vec::new(),
    };
    cursor.primed = true;
    usage
}

fn pull_codex(
    home: &Path,
    cwd: &Path,
    resume_id: Option<&str>,
    model_hint: Option<&str>,
    cursor: &mut TuiUsageCursor,
) -> Option<Vec<TuiTokenUsage>> {
    let path = find_codex_rollout(home, cwd, resume_id)?;
    let chunk = read_from_offset(&path, &mut cursor.byte_offset)?;
    let usage = parse_codex_usage_chunk(&chunk, model_hint);
    if usage.is_empty() {
        None
    } else {
        Some(usage)
    }
}

fn pull_grok(
    home: &Path,
    cwd: &Path,
    resume_id: Option<&str>,
    cursor: &mut TuiUsageCursor,
) -> Option<Vec<TuiTokenUsage>> {
    let path = find_grok_usage(home, cwd, resume_id)?;
    let current = read_grok_models(&path)?;
    let mut usage = Vec::new();
    for (model, now) in &current {
        let prev = cursor.models.get(model).cloned().unwrap_or_default();
        let input = now.input_tokens - prev.input_tokens;
        let output = now.output_tokens - prev.output_tokens;
        let cached = now.cached_input_tokens - prev.cached_input_tokens;
        let ticks = now.cost_ticks - prev.cost_ticks;
        if input <= 0 && output <= 0 {
            continue;
        }
        usage.push(TuiTokenUsage {
            agent: "grok".to_string(),
            model: model.clone(),
            input_tokens: input.max(0),
            output_tokens: output.max(0),
            cached_input_tokens: Some(cached.max(0)),
            cost_usd: (ticks > 0).then_some(ticks as f64 / 10_000_000_000.0),
        });
    }
    cursor.models = current;
    if usage.is_empty() {
        None
    } else {
        Some(usage)
    }
}

fn pull_agy(
    cwd: &Path,
    resume_id: Option<&str>,
    cursor: &mut TuiUsageCursor,
) -> Vec<TuiTokenUsage> {
    let Some(path) = AgyTuiProfile::locate_transcript_file(cwd, resume_id) else {
        return Vec::new();
    };
    let Some(chunk) = read_from_offset(&path, &mut cursor.byte_offset) else {
        return Vec::new();
    };
    parse_agy_usage_chunk(&chunk)
}

pub fn parse_codex_usage_chunk(chunk: &str, model_hint: Option<&str>) -> Vec<TuiTokenUsage> {
    let mut current_model = model_hint.unwrap_or("codex").to_string();
    let mut sums: BTreeMap<String, (i64, i64, i64)> = BTreeMap::new();
    for line in chunk.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let payload = value.get("payload").unwrap_or(&value);
        if payload.get("type").and_then(Value::as_str) == Some("turn_context") {
            if let Some(model) = payload.get("model").and_then(Value::as_str) {
                if !model.is_empty() {
                    current_model = model.to_string();
                }
            }
        }
        let Some(last) = payload.pointer("/info/last_token_usage") else {
            continue;
        };
        let input = json_i64(last, "input_tokens").unwrap_or(0);
        let output = json_i64(last, "output_tokens").unwrap_or(0);
        if input <= 0 && output <= 0 {
            continue;
        }
        let cached = json_i64(last, "cached_input_tokens").unwrap_or(0);
        let entry = sums.entry(current_model.clone()).or_insert((0, 0, 0));
        entry.0 += input;
        entry.1 += output;
        entry.2 += cached;
    }
    sums.into_iter()
        .map(|(model, (input, output, cached))| TuiTokenUsage {
            agent: "codex".to_string(),
            model,
            input_tokens: input,
            output_tokens: output,
            cached_input_tokens: (cached > 0).then_some(cached),
            cost_usd: None,
        })
        .collect()
}

pub fn parse_agy_usage_chunk(chunk: &str) -> Vec<TuiTokenUsage> {
    let mut sums: BTreeMap<String, (i64, i64, i64)> = BTreeMap::new();
    for line in chunk.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let source = value.get("source").and_then(Value::as_str).unwrap_or("");
        if source != "MODEL" {
            continue;
        }
        let input = json_i64(&value, "input_tokens").unwrap_or(0);
        let output = json_i64(&value, "output_tokens").unwrap_or(0);
        if input <= 0 && output <= 0 {
            continue;
        }
        let model = value
            .get("model")
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty())
            .unwrap_or("agy")
            .to_string();
        let cached = json_i64(&value, "cache_read_tokens").unwrap_or(0);
        let entry = sums.entry(model).or_insert((0, 0, 0));
        entry.0 += input;
        entry.1 += output;
        entry.2 += cached;
    }
    sums.into_iter()
        .map(|(model, (input, output, cached))| TuiTokenUsage {
            agent: "agy".to_string(),
            model,
            input_tokens: input,
            output_tokens: output,
            cached_input_tokens: (cached > 0).then_some(cached),
            cost_usd: None,
        })
        .collect()
}

fn find_codex_rollout(home: &Path, cwd: &Path, resume_id: Option<&str>) -> Option<PathBuf> {
    let mut files = Vec::new();
    collect_jsonl(&home.join("sessions"), 0, &mut files);
    let cwd_str = cwd.to_string_lossy();
    let mut best: Option<(PathBuf, i32, SystemTime)> = None;
    for path in files {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let resume_match = resume_id.is_some_and(|id| !id.is_empty() && name.contains(id));
        let cwd_match = read_prefix(&path, 8192).contains(cwd_str.as_ref());
        if !resume_match && !cwd_match {
            continue;
        }
        let score = i32::from(resume_match) * 1000 + i32::from(cwd_match) * 10;
        let Ok(modified) = path.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        let replace = best.as_ref().is_none_or(|(_, best_score, best_time)| {
            score > *best_score || (score == *best_score && modified > *best_time)
        });
        if replace {
            best = Some((path, score, modified));
        }
    }
    best.map(|(path, _, _)| path)
}

fn find_grok_usage(home: &Path, cwd: &Path, resume_id: Option<&str>) -> Option<PathBuf> {
    let encoded = cwd.to_string_lossy().replace('/', "%2F");
    let dir = home.join("sessions").join(encoded);
    if !dir.is_dir() {
        return None;
    }
    if let Some(id) = resume_id.filter(|id| !id.is_empty()) {
        let exact = dir.join(id).join("usage.json");
        if exact.is_file() {
            return Some(exact);
        }
    }
    let mut newest: Option<(PathBuf, SystemTime)> = None;
    let groups = fs::read_dir(&dir).ok()?;
    for group in groups.flatten() {
        let candidate = group.path().join("usage.json");
        if !candidate.is_file() {
            continue;
        }
        let Ok(modified) = candidate.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if newest.as_ref().is_none_or(|(_, best)| modified > *best) {
            newest = Some((candidate, modified));
        }
    }
    newest.map(|(path, _)| path)
}

fn read_grok_models(path: &Path) -> Option<BTreeMap<String, ModelTotals>> {
    let text = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let session = value.get("session")?;
    if let Some(map) = session.get("modelUsage").and_then(Value::as_object) {
        if !map.is_empty() {
            let models = map
                .iter()
                .filter_map(|(name, entry)| Some((name.clone(), model_totals(entry)?)))
                .collect::<BTreeMap<_, _>>();
            if !models.is_empty() {
                return Some(models);
            }
        }
    }
    let name = session
        .get("primaryModelId")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or("grok");
    Some(BTreeMap::from([(name.to_string(), model_totals(session)?)]))
}

fn model_totals(value: &Value) -> Option<ModelTotals> {
    Some(ModelTotals {
        input_tokens: json_i64(value, "inputTokens")?,
        output_tokens: json_i64(value, "outputTokens").unwrap_or(0),
        cached_input_tokens: json_i64(value, "cachedReadTokens").unwrap_or(0),
        cost_ticks: json_i64(value, "costUsdTicks").unwrap_or(0),
    })
}

fn read_from_offset(path: &Path, offset: &mut u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len < *offset {
        *offset = len;
        return None;
    }
    if len == *offset {
        return None;
    }
    file.seek(SeekFrom::Start(*offset)).ok()?;
    let mut buf = String::new();
    file.read_to_string(&mut buf).ok()?;
    *offset = len;
    Some(buf)
}

fn file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn read_prefix(path: &Path, max: usize) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let mut buf = vec![0; max];
    let Ok(n) = file.read(&mut buf) else {
        return String::new();
    };
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

fn collect_jsonl(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl(&path, depth + 1, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

fn json_i64(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_u64().and_then(|n| i64::try_from(n).ok()))
            .or_else(|| v.as_f64().map(|n| n as i64))
    })
}

fn codex_home() -> Option<PathBuf> {
    std::env::var("CODEX_HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home().map(|home| home.join(".codex")))
}

fn grok_home() -> Option<PathBuf> {
    std::env::var("GROK_HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home().map(|home| home.join(".grok")))
}

fn user_home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_chunk_sums_last_token_usage_after_the_cursor() {
        let first = r#"{"payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10,"output_tokens":1}}}}"#;
        let second = r#"{"payload":{"type":"turn_context","model":"gpt-5.3-codex"}}
{"payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":1000,"cached_input_tokens":40,"output_tokens":25}}}}"#;
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathBuf::from("/work/demo");
        let nested = dir.path().join("sessions/2026/11/20");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("rollout-demo.jsonl");
        fs::write(&file, format!("{first}\n{{\"cwd\":\"/work/demo\"}}\n")).unwrap();
        let mut cursor = TuiUsageCursor::default();
        let primed = find_codex_rollout(dir.path(), &cwd, None).unwrap();
        cursor.byte_offset = file_len(&primed);
        cursor.primed = true;
        fs::write(
            &file,
            format!(
                "{}\n{{\"cwd\":\"/work/demo\"}}\n{second}\n",
                fs::read_to_string(&file).unwrap()
            ),
        )
        .unwrap();
        let usage = pull_codex(dir.path(), &cwd, None, Some("codex"), &mut cursor).unwrap();
        assert_eq!(usage.len(), 1);
        assert_eq!(usage[0].model, "gpt-5.3-codex");
        assert_eq!(usage[0].input_tokens, 1000);
        assert_eq!(usage[0].output_tokens, 25);
        assert_eq!(usage[0].cached_input_tokens, Some(40));
        assert!(pull_codex(dir.path(), &cwd, None, None, &mut cursor).is_none());
    }

    #[test]
    fn grok_usage_delta_uses_published_tick_scale() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = PathBuf::from("/work/demo");
        let session = dir
            .path()
            .join("sessions")
            .join(cwd.to_string_lossy().replace('/', "%2F"))
            .join("sess");
        fs::create_dir_all(&session).unwrap();
        let usage_path = session.join("usage.json");
        fs::write(
            &usage_path,
            r#"{"session":{"primaryModelId":"grok-4.7","inputTokens":100,"outputTokens":10,"cachedReadTokens":40,"costUsdTicks":10000000000,"modelUsage":{"grok-4.7":{"inputTokens":100,"outputTokens":10,"cachedReadTokens":40,"costUsdTicks":10000000000}}}}"#,
        )
        .unwrap();
        let mut cursor = TuiUsageCursor {
            primed: true,
            models: read_grok_models(&usage_path).unwrap(),
            ..Default::default()
        };
        fs::write(
            &usage_path,
            r#"{"session":{"primaryModelId":"grok-4.7","inputTokens":150,"outputTokens":18,"cachedReadTokens":50,"costUsdTicks":20000000000,"modelUsage":{"grok-4.7":{"inputTokens":150,"outputTokens":18,"cachedReadTokens":50,"costUsdTicks":20000000000}}}}"#,
        )
        .unwrap();
        let usage = pull_grok(dir.path(), &cwd, Some("sess"), &mut cursor).unwrap();
        assert_eq!(usage[0].input_tokens, 50);
        assert_eq!(usage[0].output_tokens, 8);
        assert!((usage[0].cost_usd.unwrap() - 1.0).abs() < 1e-9);
    }

    #[test]
    fn agy_chunk_sums_model_steps_only() {
        let chunk = r#"{"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hi"}
{"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-medium","input_tokens":1200,"cache_read_tokens":300,"output_tokens":40}
{"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-medium","input_tokens":80,"output_tokens":10}"#;
        let usage = parse_agy_usage_chunk(chunk);
        assert_eq!(usage.len(), 1);
        assert_eq!(usage[0].agent, "agy");
        assert_eq!(usage[0].model, "gemini-4-neon-medium");
        assert_eq!(usage[0].input_tokens, 1280);
        assert_eq!(usage[0].output_tokens, 50);
        assert_eq!(usage[0].cached_input_tokens, Some(300));
    }

    #[test]
    fn unrelated_codex_session_is_not_counted() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("sessions/2026/11/20");
        fs::create_dir_all(&nested).unwrap();
        fs::write(
            nested.join("rollout-other.jsonl"),
            "{\"cwd\":\"/somewhere/else\"}\n{\"payload\":{\"type\":\"token_count\",\"info\":{\"last_token_usage\":{\"input_tokens\":9,\"output_tokens\":1}}}}\n",
        )
        .unwrap();
        assert!(find_codex_rollout(dir.path(), Path::new("/work/demo"), None).is_none());
    }
}
