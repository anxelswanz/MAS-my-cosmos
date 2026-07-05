import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeExecutor } from "./claude-executor.ts";
import type { CliSpawnResult, CliSpawnSpec } from "./cli-spawn.ts";
import type { AgentExecutionContext } from "./task-runner.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-claude-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const loadAgent = async () => ({
  id: "researcher@team-a",
  name: "researcher",
  team: "team-a",
  personality: "Be rigorous.",
  model: "claude-sonnet-4-6",
});

function successResult(sessionId: string): CliSpawnResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    events: [
      { type: "system", subtype: "init", session_id: sessionId },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "mcp__cosmos__ws_write", input: { path: "report.md", content: "..." } }] },
      },
      { type: "result", subtype: "success", result: 'wrote it\nMYCOSMOS_RESULT: {"summary":"Research complete","artifactPaths":[]}' },
    ],
  };
}

test("spawns claude with mcp-config, stdin task body, and maps a successful result", async () => {
  let captured: CliSpawnSpec | undefined;
  const executor = new ClaudeCodeExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async (spec) => {
      captured = spec;
      return successResult("sess-1");
    },
  });

  const result = await executor.execute(executionContext());

  expect(result.summary).toBe("Research complete");
  expect(result.artifactPaths).toEqual(["report.md"]);
  expect(captured?.command).toBe("claude");
  expect(captured?.args).toContain("--permission-mode");
  expect(captured?.args).toContain("bypassPermissions");
  expect(captured?.args).toContain("--strict-mcp-config");
  const mcpIdx = captured!.args.indexOf("--mcp-config");
  expect(mcpIdx).toBeGreaterThan(-1);
  expect(JSON.parse(captured!.args[mcpIdx + 1])).toEqual({
    mcpServers: { cosmos: { type: "http", url: "http://127.0.0.1:8787/mcp/team-a/researcher" } },
  });
  expect(captured?.stdin).toContain("Research the architecture");
  expect(captured?.args).not.toContain("--resume"); // no prior session yet
});

test("persists the session id and resumes it on the next task for the same agent", async () => {
  let firstArgs: string[] = [];
  let secondArgs: string[] = [];
  let call = 0;
  const executor = new ClaudeCodeExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async (spec) => {
      call += 1;
      if (call === 1) {
        firstArgs = spec.args;
        return successResult("sess-42");
      }
      secondArgs = spec.args;
      return successResult("sess-42");
    },
  });

  await executor.execute(executionContext());
  await executor.execute(executionContext());

  expect(firstArgs).not.toContain("--resume");
  const resumeIdx = secondArgs.indexOf("--resume");
  expect(resumeIdx).toBeGreaterThan(-1);
  expect(secondArgs[resumeIdx + 1]).toBe("sess-42");

  const sessionFile = join(root, "agents", "researcher_team-a", "workdir", "claude-session.json");
  expect(JSON.parse(readFileSync(sessionFile, "utf-8")).sessionId).toBe("sess-42");
});

test("classifies a non-zero exit with no result event as a retryable crash", async () => {
  const executor = new ClaudeCodeExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async () => ({ exitCode: 1, stdout: "", stderr: "auth error", events: [] }),
  });

  await expect(executor.execute(executionContext())).rejects.toMatchObject({ kind: "crash" });
});

test("falls back to a fresh (non-resumed) run when resuming a stale session fails outright", async () => {
  let call = 0;
  const attemptedArgs: string[][] = [];
  const executor = new ClaudeCodeExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async (spec) => {
      call += 1;
      attemptedArgs.push(spec.args);
      if (call === 1) return successResult("sess-stale"); // first task establishes a session
      if (spec.args.includes("--resume")) {
        // Simulate a stale/corrupt session: the CLI dies before emitting any event.
        return { exitCode: 1, stdout: "", stderr: "no conversation found with session id", events: [] };
      }
      return successResult("sess-fresh");
    },
  });

  await executor.execute(executionContext()); // seeds sess-stale
  const result = await executor.execute(executionContext());

  expect(result.summary).toBe("Research complete");
  expect(attemptedArgs[1]).toContain("--resume"); // second overall call: the failed resume attempt
  expect(attemptedArgs[2]).not.toContain("--resume"); // then the successful retry without it
});

function executionContext(): AgentExecutionContext {
  return {
    run: {
      id: "run-1",
      team: {
        id: "team-a",
        name: "Team A",
        leadAgentId: "lead@team-a",
        members: [{ agentId: "researcher@team-a", role: "researcher" }],
      },
      objective: "Research and verify",
      workflow: { id: "workflow-1", version: 1, tasks: [] },
      status: "running",
      holdsExecutionSlot: true,
      createdAt: 1,
      updatedAt: 1,
    },
    task: {
      id: "research",
      title: "Research",
      instructions: "Research the architecture",
      assigneeAgentId: "researcher@team-a",
      dependsOn: [],
      decision: "fa",
      status: "running",
    },
    attempt: 1,
    signal: new AbortController().signal,
  };
}
