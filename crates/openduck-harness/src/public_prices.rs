//! Published model prices used when the platform has no configured rate.
//!
//! Resolution order for a missing call cost is the bundled canonical registry,
//! then a disk cache of the public LiteLLM price list. The cache is refreshed
//! from the network at task settlement when it is missing or older than a week.
//! Unit tests never open the network. A rate that is not in either source stays
//! unknown; this module does not invent one.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const LITELLM_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const CACHE_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PriceCacheFile {
    fetched_at: u64,
    rates: BTreeMap<String, [f64; 2]>,
}

struct LoadedRates {
    path: PathBuf,
    modified: SystemTime,
    rates: BTreeMap<String, (f64, f64)>,
}

static LOADED: Mutex<Option<LoadedRates>> = Mutex::new(None);

/// USD per million tokens, `(input, output)`, when a source actually lists both.
pub fn rate_per_million(provider: &str, model: &str) -> Option<(f64, f64)> {
    if matches!(provider, "ollama" | "local" | "azure_foundry") {
        return None;
    }
    canonical_rate(provider, model).or_else(|| published_rate(model))
}

pub fn cost_usd(provider: &str, model: &str, input_tokens: i64, output_tokens: i64) -> Option<f64> {
    let (input_rate, output_rate) = rate_per_million(provider, model)?;
    if input_tokens <= 0 && output_tokens <= 0 {
        return None;
    }
    Some(tokens_cost(
        input_tokens.max(0),
        output_tokens.max(0),
        input_rate,
        output_rate,
    ))
}

pub fn tokens_cost(
    input_tokens: i64,
    output_tokens: i64,
    input_rate: f64,
    output_rate: f64,
) -> f64 {
    (input_tokens as f64 * input_rate + output_tokens as f64 * output_rate) / 1_000_000.0
}

/// Download the public list when the disk cache is missing or stale.
///
/// Safe to call at task end. Returns immediately in tests and when
/// `OPENDUCK_SKIP_PUBLIC_PRICE_LOOKUP` is set. A failed download leaves the
/// previous cache in place.
pub fn ensure_public_price_cache() {
    if cfg!(test) || std::env::var_os("OPENDUCK_SKIP_PUBLIC_PRICE_LOOKUP").is_some() {
        return;
    }
    if cache_is_fresh() {
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(download_public_prices);
        let _ = tx.send(result);
    });
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(err))) => {
            tracing::warn!(error = %err, "public model price list was not updated");
        }
        Ok(Err(_)) => {
            tracing::warn!("public model price list update panicked");
        }
        Err(_) => {
            tracing::warn!("public model price list update timed out");
        }
    }
}

fn canonical_rate(provider: &str, model: &str) -> Option<(f64, f64)> {
    let canonical = openduck_provider_types::canonical::maybe_get_canonical_model(provider, model)?;
    let input = canonical.cost.input?;
    let output = canonical.cost.output?;
    if input == 0.0 && output == 0.0 {
        return None;
    }
    Some((input, output))
}

fn published_rate(model: &str) -> Option<(f64, f64)> {
    let rates = load_published_rates()?;
    lookup_rate(&rates, model)
}

fn lookup_rate(rates: &BTreeMap<String, (f64, f64)>, model: &str) -> Option<(f64, f64)> {
    let model = model.trim();
    if model.is_empty() {
        return None;
    }
    if let Some(rate) = rates.get(model) {
        return Some(*rate);
    }
    let lower = model.to_ascii_lowercase();
    if let Some(rate) = rates.get(&lower) {
        return Some(*rate);
    }
    if let Some((_, bare)) = model.rsplit_once('/') {
        if let Some(rate) = rates
            .get(bare)
            .or_else(|| rates.get(&bare.to_ascii_lowercase()))
        {
            return Some(*rate);
        }
    }
    rates
        .iter()
        .find(|(key, _)| {
            key.eq_ignore_ascii_case(model)
                || key
                    .rsplit_once('/')
                    .is_some_and(|(_, bare)| bare.eq_ignore_ascii_case(model))
        })
        .map(|(_, rate)| *rate)
}

fn load_published_rates() -> Option<BTreeMap<String, (f64, f64)>> {
    let path = cache_path()?;
    let modified = fs::metadata(&path).ok()?.modified().ok()?;
    let mut guard = LOADED.lock().ok()?;
    if let Some(loaded) = guard.as_ref() {
        if loaded.path == path && loaded.modified == modified {
            return Some(loaded.rates.clone());
        }
    }
    let text = fs::read_to_string(&path).ok()?;
    let parsed: PriceCacheFile = serde_json::from_str(&text).ok()?;
    let rates = parsed
        .rates
        .into_iter()
        .map(|(model, pair)| (model, (pair[0], pair[1])))
        .collect::<BTreeMap<_, _>>();
    *guard = Some(LoadedRates {
        path,
        modified,
        rates: rates.clone(),
    });
    Some(rates)
}

fn cache_is_fresh() -> bool {
    let Some(path) = cache_path() else {
        return false;
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<PriceCacheFile>(&text) else {
        return false;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    now.saturating_sub(parsed.fetched_at) < CACHE_TTL.as_secs() && !parsed.rates.is_empty()
}

fn cache_path() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("OPENDUCK_PUBLIC_PRICE_CACHE") {
        return Some(PathBuf::from(explicit));
    }
    let state = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("state"))
        })?;
    Some(state.join("openduck").join("model_prices_litellm.json"))
}

fn download_public_prices() -> anyhow::Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(4))
            .build()?;
        let body = client
            .get(LITELLM_URL)
            .header("user-agent", "openduck-price-cache")
            .send()
            .await?
            .error_for_status()?
            .text()
            .await?;
        let rates = rates_from_litellm_json(&body)?;
        write_cache(&rates)
    })
}

pub fn rates_from_litellm_json(body: &str) -> anyhow::Result<BTreeMap<String, (f64, f64)>> {
    let value: Value = serde_json::from_str(body)?;
    let Some(object) = value.as_object() else {
        anyhow::bail!("public price list was not an object");
    };
    let mut rates = BTreeMap::new();
    for (name, entry) in object {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(input) = entry.get("input_cost_per_token").and_then(Value::as_f64) else {
            continue;
        };
        let Some(output) = entry.get("output_cost_per_token").and_then(Value::as_f64) else {
            continue;
        };
        if !input.is_finite() || !output.is_finite() || input < 0.0 || output < 0.0 {
            continue;
        }
        rates.insert(name.clone(), (input * 1_000_000.0, output * 1_000_000.0));
    }
    if rates.is_empty() {
        anyhow::bail!("public price list had no usable model rates");
    }
    Ok(rates)
}

fn write_cache(rates: &BTreeMap<String, (f64, f64)>) -> anyhow::Result<()> {
    let path = cache_path().ok_or_else(|| anyhow::anyhow!("no state directory for price cache"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = PriceCacheFile {
        fetched_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        rates: rates
            .iter()
            .map(|(model, (input, output))| (model.clone(), [*input, *output]))
            .collect(),
    };
    let json = serde_json::to_string(&file)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json)?;
    fs::rename(&tmp, &path)?;
    if let Ok(mut guard) = LOADED.lock() {
        *guard = None;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn litellm_json_converts_per_token_rates_to_per_million() {
        let body = r#"{
            "sample_spec": "ignore",
            "gpt-4o-mini": {
                "input_cost_per_token": 0.00000015,
                "output_cost_per_token": 0.0000006
            },
            "openai/gpt-4o": {
                "input_cost_per_token": 0.0000025,
                "output_cost_per_token": 0.00001
            },
            "broken": {"input_cost_per_token": 1}
        }"#;
        let rates = rates_from_litellm_json(body).unwrap();
        assert_eq!(rates.get("gpt-4o-mini"), Some(&(0.15, 0.6)));
        assert_eq!(rates.get("openai/gpt-4o"), Some(&(2.5, 10.0)));
        assert!(!rates.contains_key("broken"));
        assert_eq!(lookup_rate(&rates, "gpt-4o"), Some((2.5, 10.0)));
        let cost = tokens_cost(1_000_000, 0, 0.15, 0.6);
        assert!((cost - 0.15).abs() < 1e-12);
    }

    #[test]
    fn disk_cache_prices_a_model_the_registry_does_not_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("prices.json");
        fs::write(
            &path,
            r#"{"fetched_at":1,"rates":{"sibling-regular":[2.5,10.0]}}"#,
        )
        .unwrap();
        let _guard = EnvGuard::set("OPENDUCK_PUBLIC_PRICE_CACHE", path.to_str().unwrap());
        if let Ok(mut loaded) = LOADED.lock() {
            *loaded = None;
        }
        let rate = published_rate("sibling-regular").unwrap();
        assert_eq!(rate, (2.5, 10.0));
        let cost = cost_usd("adaptive", "sibling-regular", 1_000_000, 0).unwrap();
        assert!((cost - 2.5).abs() < 1e-12);
    }

    struct EnvGuard {
        key: &'static str,
        previous: Option<String>,
    }

    impl EnvGuard {
        fn set(key: &'static str, value: &str) -> Self {
            let previous = std::env::var(key).ok();
            std::env::set_var(key, value);
            Self { key, previous }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            if let Some(previous) = &self.previous {
                std::env::set_var(self.key, previous);
            } else {
                std::env::remove_var(self.key);
            }
            if let Ok(mut loaded) = LOADED.lock() {
                *loaded = None;
            }
        }
    }
}
