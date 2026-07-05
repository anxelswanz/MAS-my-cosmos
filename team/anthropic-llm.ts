// Default LLMClient for the Planner — a thin fetch wrapper over the Anthropic
// Messages API (no SDK dependency). Key comes from the environment; if absent, the
// sidecar simply runs without auto-planning (proposeRun throws until configured).
import type { LLMClient } from "./planner.ts";

export class AnthropicLLMClient implements LLMClient {
  constructor(
    private readonly apiKey: string,
    private readonly model = process.env.MYCOSMOS_PLANNER_MODEL ?? "claude-sonnet-5",
  ) {}

  async complete(input: { system: string; prompt: string }): Promise<string> {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 2048,
        system: input.system,
        messages: [{ role: "user", content: input.prompt }],
      }),
    });
    if (!res.ok) {
      throw new Error(`anthropic ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = data.content?.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    if (!text) throw new Error("empty response from anthropic");
    return text;
  }
}
