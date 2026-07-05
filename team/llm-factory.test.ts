import { expect, test } from "bun:test";
import { createPlannerLLM } from "./llm-factory.ts";

test("builds an anthropic planner client from credentials", () => {
  const llm = createPlannerLLM({ provider: "anthropic", apiKey: "sk-a", model: "claude-opus-4-8" });
  expect(typeof llm.complete).toBe("function");
});

test("builds an openai-compatible client for deepseek/openai/kimi/ollama", () => {
  for (const provider of ["openai", "deepseek", "kimi", "ollama"]) {
    const llm = createPlannerLLM({ provider, apiKey: "sk", model: "m" });
    expect(typeof llm.complete).toBe("function");
  }
});

test("rejects an unknown provider with a clear message", () => {
  expect(() => createPlannerLLM({ provider: "mystery", apiKey: "sk" })).toThrow(/provider/i);
});

test("rejects a missing api key", () => {
  expect(() => createPlannerLLM({ provider: "anthropic", apiKey: "" })).toThrow(/api key/i);
});
