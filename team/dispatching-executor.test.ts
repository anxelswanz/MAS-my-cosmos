import { expect, test } from "bun:test";
import { DispatchingExecutor } from "./dispatching-executor.ts";
import type { AgentExecutionContext, AgentExecutor } from "./task-runner.ts";

function fakeExecutor(tag: string): AgentExecutor {
  return { execute: async () => ({ summary: tag, artifactPaths: [] }) };
}

function contextFor(agentId: string): AgentExecutionContext {
  return {
    run: {
      id: "run-1",
      team: { id: "team-a", name: "Team A", leadAgentId: agentId, members: [{ agentId, role: "member" }] },
      objective: "obj",
      workflow: { id: "workflow-1", version: 1, tasks: [] },
      status: "running",
      holdsExecutionSlot: true,
      createdAt: 1,
      updatedAt: 1,
    },
    task: { id: "t1", title: "T", instructions: "do it", assigneeAgentId: agentId, dependsOn: [], decision: "fa", status: "running" },
    attempt: 1,
    signal: new AbortController().signal,
  };
}

test("dispatches to the executor registered for the agent's backend", async () => {
  const dispatcher = new DispatchingExecutor(
    { readAgent: async () => ({ backend: "claude-code" }) },
    { astraea: fakeExecutor("astraea"), "claude-code": fakeExecutor("claude-code"), codex: fakeExecutor("codex") },
  );

  const result = await dispatcher.execute(contextFor("researcher@team-a"));

  expect(result.summary).toBe("claude-code");
});

test("falls back to astraea when the backend has no registered executor (e.g. hermes/raw-api)", async () => {
  const dispatcher = new DispatchingExecutor(
    { readAgent: async () => ({ backend: "hermes" }) },
    { astraea: fakeExecutor("astraea"), "claude-code": fakeExecutor("claude-code"), codex: fakeExecutor("codex") },
  );

  const result = await dispatcher.execute(contextFor("researcher@team-a"));

  expect(result.summary).toBe("astraea");
});

test("falls back to astraea when the agent config can't be read", async () => {
  const dispatcher = new DispatchingExecutor(
    {
      readAgent: async () => {
        throw new Error("ENOENT");
      },
    },
    { astraea: fakeExecutor("astraea"), "claude-code": fakeExecutor("claude-code"), codex: fakeExecutor("codex") },
  );

  const result = await dispatcher.execute(contextFor("researcher@team-a"));

  expect(result.summary).toBe("astraea");
});
