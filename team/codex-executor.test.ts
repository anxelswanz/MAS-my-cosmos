import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexExecutor } from "./codex-executor.ts";
import type { CliSpawnResult, CliSpawnSpec } from "./cli-spawn.ts";
import type { AgentExecutionContext } from "./task-runner.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-codex-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const loadAgent = async () => ({
  id: "researcher@team-a",
  name: "researcher",
  team: "team-a",
  personality: "Be rigorous.",
  model: "gpt-5-codex",
});

function successResult(sessionId: string): CliSpawnResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    events: [
      { id: "0", msg: { type: "session_configured", session_id: sessionId } },
      { id: "1", msg: { type: "mcp_tool_call_end", server: "cosmos", tool: "ws_write", arguments: { path: "report.md", content: "..." } } },
      { id: "2", msg: { type: "task_complete", last_agent_message: 'wrote it\nMYCOSMOS_RESULT: {"summary":"Research complete","artifactPaths":[]}' } },
    ],
  };
}

test("spawns codex exec with mcp config, sandbox flags, stdin task body, and maps a successful result", async () => {
  let captured: CliSpawnSpec | undefined;
  const executor = new CodexExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async (spec) => {
      captured = spec;
      return successResult("thread-1");
    },
  });

  const result = await executor.execute(executionContext());

  expect(result.summary).toBe("Research complete");
  expect(result.artifactPaths).toEqual(["report.md"]);
  expect(captured?.command).toBe("codex");
  expect(captured?.args[0]).toBe("exec");
  expect(captured?.args).toContain("--json");
  expect(captured?.args).toContain("--sandbox");
  expect(captured?.args).toContain("workspace-write");
  expect(captured?.args).toContain("--add-dir");
  expect(captured?.args.at(-1)).toBe("-"); // prompt read from stdin
  expect(captured?.stdin).toContain("Research the architecture");
  const configs = captured!.args.filter((a, i) => captured!.args[i - 1] === "--config");
  expect(configs.some((c) => c.startsWith('mcp_servers.cosmos.url="http://127.0.0.1:8787/mcp/team-a/researcher"'))).toBe(true);
  expect(configs.some((c) => c.startsWith("mcp_servers.cosmos.enabled=true"))).toBe(true);
  expect(captured?.args).not.toContain("resume");
});

test("persists the thread id and resumes it as a subcommand on the next task", async () => {
  let firstArgs: string[] = [];
  let secondArgs: string[] = [];
  let call = 0;
  const executor = new CodexExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async (spec) => {
      call += 1;
      if (call === 1) {
        firstArgs = spec.args;
        return successResult("thread-42");
      }
      secondArgs = spec.args;
      return successResult("thread-42");
    },
  });

  await executor.execute(executionContext());
  await executor.execute(executionContext());

  expect(firstArgs).not.toContain("resume");
  expect(secondArgs[0]).toBe("exec");
  expect(secondArgs[1]).toBe("resume");
  expect(secondArgs[2]).toBe("thread-42");
  expect(secondArgs).not.toContain("--sandbox"); // resume can't re-pass sandbox/add-dir
  expect(secondArgs).not.toContain("--add-dir");

  const sessionFile = join(root, "agents", "researcher_team-a", "workdir", "codex-session.json");
  expect(JSON.parse(readFileSync(sessionFile, "utf-8")).threadId).toBe("thread-42");
});

test("classifies a non-zero exit with no task_complete event as a retryable crash", async () => {
  const executor = new CodexExecutor({
    rootDir: root,
    port: "8787",
    loadAgent,
    runner: async () => ({ exitCode: 1, stdout: "", stderr: "sandbox denied", events: [] }),
  });

  await expect(executor.execute(executionContext())).rejects.toMatchObject({ kind: "crash" });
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
