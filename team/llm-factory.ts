// Planner LLM factory. The Orchestrator's Planner reuses the credentials + model of an
// existing agent (chosen by the UI — normally the lead), so there is one roster and one
// source of truth: no separate "planner key". Given a provider + model + api key, this
// returns the right LLMClient. Anthropic uses the Messages API; everyone else
// (openai/deepseek/kimi/ollama) speaks the OpenAI chat-completions format.
import { AnthropicLLMClient } from "./anthropic-llm.ts";
import type { LLMClient } from "./planner.ts";

export interface PlannerCredentials {
  provider: string; // anthropic | openai | deepseek | kimi | ollama
  apiKey: string;
  model?: string;
  baseUrl?: string; // override the provider default (e.g. self-hosted ollama)
}

// OpenAI-compatible base URLs. deepseek/kimi/ollama all expose /chat/completions.
const OPENAI_COMPATIBLE: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  kimi: "https://api.moonshot.cn/v1",
  ollama: "http://localhost:11434/v1",
};

/** A minimal OpenAI chat-completions client — no SDK, just fetch. */
class OpenAICompatibleLLMClient implements LLMClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly model: string,
  ) {}

  async complete(input: { system: string; prompt: string }): Promise<string> {
    if (!this.model) {
      throw new Error(
        "planner has no model set — pick a real model for the lead agent (e.g. deepseek-chat / gpt-4o), or set MODEL in ~/.astraea/.env",
      );
    }
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        // Generous budget so a reasoning model doesn't spend it all on the chain-of-thought
        // and return empty content.
        max_tokens: 4096,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`planner provider ${this.baseUrl} (${this.model}) → ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string; reasoning_content?: string } }>;
      error?: { message?: string };
    };
    if (data.error?.message) throw new Error(`planner provider error: ${data.error.message}`);
    const choice = data.choices?.[0];
    // Some reasoning models leave `content` empty and put the answer in `reasoning_content`.
    const text = choice?.message?.content?.trim() || choice?.message?.reasoning_content?.trim();
    if (!text) {
      const reason = choice?.finish_reason ?? "unknown";
      const snippet = JSON.stringify(data).slice(0, 400);
      throw new Error(
        `empty response from planner provider (model ${this.model}, finish_reason=${reason}). ` +
          `If finish_reason=length, the model likely isn't returning JSON within the token budget; try a non-reasoning model. Raw: ${snippet}`,
      );
    }
    return text;
  }
}

export function createPlannerLLM(creds: PlannerCredentials): LLMClient {
  if (!creds.apiKey) throw new Error("planner needs an api key from the lead agent");
  const provider = creds.provider.toLowerCase();
  if (provider === "anthropic") {
    return new AnthropicLLMClient(creds.apiKey, creds.model);
  }
  const base = creds.baseUrl ?? OPENAI_COMPATIBLE[provider];
  if (!base) throw new Error(`unsupported planner provider: ${creds.provider}`);
  return new OpenAICompatibleLLMClient(creds.apiKey, base, creds.model ?? "");
}
