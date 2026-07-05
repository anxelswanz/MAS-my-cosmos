// Core data model for v0.1.0 (M1). Mirrors Doc 05 — the M1 subset:
// an agent is a config + a spawnable backend. Teams/workflows/evolution come later.

export type Backend = "claude-code" | "codex" | "astraea" | "hermes" | "raw-api";

export type MemoryStrategy = "none" | "session" | "vector" | "notes";

export interface Agent {
  id: string; // name@team (deterministic identity, P9)
  name: string;
  team: string;
  avatar: string; // "gallery:<n>" | "data:..." (upload) | "" (hash fallback). No emoji.
  backend: Backend;
  provider: string; // model provider — only meaningful for open-source backends
  model: string;
  personality: string;
  memory: MemoryStrategy;
  x: number;
  y: number;
}

// A reusable Team (squad). First-class persisted entity — its own id, an editable name, and
// a member set. Teams sediment automatically from runs (dedup by member set) and can be
// dropped back onto the canvas to dispatch a fresh task. Mirrors the Rust `Team` struct.
export interface Team {
  id: string;
  name: string;
  memberIds: string[];
  leadAgentId?: string | null;
  createdAt: number;
  updatedAt: number;
}

// Live run status painted on the canvas (status glow). Not persisted.
export type RunStatus = "idle" | "thinking" | "running" | "waiting" | "error";

export interface RunState {
  status: RunStatus;
  stream: string; // accumulated streamed text from the backend
  costUsd?: number;
}

// astraea/claude-code/codex 均已接入（三者都是子进程 CLI + 反向 MCP 回连同一套 team 后端）；
// hermes/raw-api 仍是预留后端，选中提示未接入。
export const BACKENDS: Backend[] = ["astraea", "hermes", "claude-code", "codex", "raw-api"];

export const WIRED_BACKENDS: Backend[] = ["astraea", "claude-code", "codex"];

// claude-code 用自家凭证，不选 provider；开源/多 provider 后端才需要。
export function needsProvider(backend: Backend): boolean {
  return backend !== "claude-code" && backend !== "codex";
}

// 各后端可选的 model provider（仅 needsProvider 的后端用到）。
// 注意：每个列表的第 0 项是该后端的默认 provider（新建 agent / 切换 backend 时取 [0]），
// 必须与 DEFAULT_MODELS[backend][0] 属于同一家，否则会出现「deepseek 模型 + anthropic
// provider」这种自相矛盾的组合，画布上展示的 provider 也会与实际不符。
export const PROVIDERS: Record<Backend, string[]> = {
  astraea: ["deepseek", "anthropic", "openai", "kimi", "ollama"],
  hermes: ["deepseek", "anthropic", "openai", "kimi", "ollama"],
  "raw-api": ["anthropic", "openai", "deepseek"],
  "claude-code": [],
  codex: [],
};

export const MEMORY_STRATEGIES: MemoryStrategy[] = ["none", "session", "vector", "notes"];

// Sensible default model per backend (just hints for the popup dropdown).
export const DEFAULT_MODELS: Record<Backend, string[]> = {
  "claude-code": ["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5"],
  codex: ["gpt-5-codex", "o4-mini"],
  astraea: ["deepseek-v4-pro", "deepseek-v4-flash"],
  hermes: ["deepseek-v4-pro", "claude-sonnet-4-6", "gpt-5-codex"],
  "raw-api": ["claude-opus-4-8", "gpt-5-codex", "deepseek-v4-pro"],
};
