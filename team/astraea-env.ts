// Read the user's GLOBAL astraea provider config from ~/.astraea/.env so the Planner can
// run out-of-the-box on whatever provider they already configured for astraea — no need
// to also stamp a key onto a MyCosmos agent. This is READ-ONLY: it mirrors the env var
// names astraea's own config.ts reads (PROVIDER + <PROVIDER>_API_KEY/_MODEL/_BASE_URL);
// astraea source is never touched. Used as a fallback when an agent has no key of its own.
import { readFileSync } from "node:fs";
import type { PlannerCredentials } from "./llm-factory.ts";

/** Parse a .env file the same lenient way astraea does (KEY=VALUE, # comments, trims). */
function parseEnv(path: string): Record<string, string> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return null; // missing file → no global config
  }
  const env: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key) env[key] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function detectProvider(raw?: string): string {
  const p = raw?.toLowerCase();
  if (p === "ollama" || p === "codex" || p === "openai" || p === "deepseek") return p;
  if (p === "kimi" || p === "moonshot") return "kimi";
  return "anthropic";
}

/** Resolve planner credentials from the global astraea .env, or null if unusable. */
export function readAstraeaEnvCredentials(envPath: string): PlannerCredentials | null {
  const env = parseEnv(envPath);
  if (!env) return null;
  const provider = detectProvider(env.PROVIDER);

  const build = (apiKey: string, model: string, baseUrl?: string): PlannerCredentials | null => {
    if (!apiKey) return null;
    return baseUrl ? { provider, apiKey, model, baseUrl } : { provider, apiKey, model };
  };

  switch (provider) {
    case "anthropic":
      return build(env.ANTHROPIC_API_KEY ?? "", env.ANTHROPIC_MODEL ?? "claude-sonnet-4-6");
    case "deepseek":
      // baseUrl left to the factory default (https://api.deepseek.com/v1).
      return build(env.DEEPSEEK_API_KEY ?? "", env.DEEPSEEK_MODEL ?? "deepseek-v4-flash");
    case "kimi":
      return build(
        env.KIMI_API_KEY ?? env.MOONSHOT_API_KEY ?? "",
        env.KIMI_MODEL ?? "kimi-k2-0905-preview",
        env.KIMI_BASE_URL,
      );
    case "openai":
      return build(env.OPENAI_API_KEY ?? "", env.OPENAI_MODEL ?? "gpt-4o", env.OPENAI_BASE_URL);
    case "ollama":
      // Local — no key required; the OpenAI-compatible client sends a placeholder bearer.
      return { provider, apiKey: env.OLLAMA_API_KEY ?? "ollama", model: env.OLLAMA_MODEL ?? "qwen2.5:7b", baseUrl: env.OLLAMA_BASE_URL };
    default:
      return null; // codex etc. — not a raw-API planner path
  }
}
