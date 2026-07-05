// Read-only view of the user's GLOBAL astraea config (~/.astraea/.env) so MyCosmos can
// offer only the providers they've actually configured. astraea source is never touched;
// we just mirror the env var names its own config.ts reads.

use std::collections::HashMap;
use std::fs;

fn global_env_path() -> std::path::PathBuf {
    let mut dir = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    dir.push(".astraea");
    dir.push(".env");
    dir
}

/// Parse a .env the same lenient way astraea does (KEY=VALUE, # comments, trimmed).
fn parse_env(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(eq) = trimmed.find('=') {
            let key = trimmed[..eq].trim().to_string();
            let val = trimmed[eq + 1..].trim().to_string();
            if !key.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

/// Providers that have usable credentials in the given .env content, in a stable order.
fn configured_providers_from(content: &str) -> Vec<String> {
    let env = parse_env(content);
    let has = |k: &str| env.get(k).map(|v| !v.is_empty()).unwrap_or(false);
    let mut out = Vec::new();
    if has("ANTHROPIC_API_KEY") {
        out.push("anthropic".to_string());
    }
    if has("DEEPSEEK_API_KEY") {
        out.push("deepseek".to_string());
    }
    if has("OPENAI_API_KEY") {
        out.push("openai".to_string());
    }
    if has("KIMI_API_KEY") || has("MOONSHOT_API_KEY") {
        out.push("kimi".to_string());
    }
    // Ollama is local (no key); offer it only if the user pointed at it explicitly.
    if env.contains_key("OLLAMA_BASE_URL") || env.contains_key("OLLAMA_MODEL") {
        out.push("ollama".to_string());
    }
    out
}

/// Configured providers from the real ~/.astraea/.env (empty if the file is missing).
pub fn configured_providers() -> Vec<String> {
    match fs::read_to_string(global_env_path()) {
        Ok(content) => configured_providers_from(&content),
        Err(_) => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_only_providers_with_keys() {
        // ANTHROPIC key is present-but-empty → excluded; deepseek + openai kept, in order.
        let env = "PROVIDER=deepseek\nDEEPSEEK_API_KEY=sk-ds\nANTHROPIC_API_KEY=\n# comment\nOPENAI_API_KEY=sk-oai\n";
        assert_eq!(
            configured_providers_from(env),
            vec!["deepseek".to_string(), "openai".to_string()]
        );
    }

    #[test]
    fn honours_moonshot_alias_for_kimi() {
        let env = "MOONSHOT_API_KEY=sk-k\n";
        assert_eq!(configured_providers_from(env), vec!["kimi".to_string()]);
    }

    #[test]
    fn ollama_offered_only_when_referenced() {
        assert_eq!(configured_providers_from("OLLAMA_MODEL=qwen2.5:7b\n"), vec!["ollama".to_string()]);
        assert!(configured_providers_from("PROVIDER=anthropic\n").is_empty());
    }
}
