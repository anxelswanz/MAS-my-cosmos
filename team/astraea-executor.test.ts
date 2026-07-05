import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AstraeaExecutor,
  type AgentProcessSpec,
  type AgentProcessRunner,
} from "./astraea-executor.ts";
import type { AgentExecutionContext } from "./task-runner.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-astraea-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("runs astraea headless (forge mode, no interactive prompt) and maps the result file", async () => {
  let captured: AgentProcessSpec | undefined;
  const processRunner: AgentProcessRunner = {
    run: async (spec) => {
      captured = spec;
      // Simulate astraea's headless task writing its result file (forge mode → no prompt).
      const workspace = spec.env.MYCOSMOS_WORKSPACE;
      writeFileSync(
        spec.env.ASTRAEA_RESULT_FILE,
        JSON.stringify({
          taskId: "research",
          output: 'wrote the report\nMYCOSMOS_RESULT: {"summary":"Research complete","artifactPaths":[]}',
          filesWritten: [join(workspace, "report.md")],
          completedAt: new Date().toISOString(),
        }),
      );
      return { exitCode: 0, stdout: "", stderr: "[vigil:headless] done" };
    },
  };
  const executor = new AstraeaExecutor({
    rootDir: root,
    astraeaDir: "/opt/astraea",
    processRunner,
    loadAgent: async () => ({
      id: "researcher@team-a",
      name: "researcher",
      team: "team-a",
      personality: "Be rigorous.",
    }),
  });

  const result = await executor.execute(executionContext());

  // ground-truth filesWritten win as artifacts, relativized to the workspace
  expect(result.summary).toBe("Research complete");
  expect(result.artifactPaths).toEqual(["report.md"]);
  // headless invocation, not interactive
  expect(captured?.command).toBe("bun");
  expect(captured?.args).toEqual(["/opt/astraea/src/cli.ts", "--headless", "--task", "research"]);
  expect(captured?.env.ASTRAEA_HEADLESS_PROMPT).toContain("Research the architecture");
  expect(captured?.env.ASTRAEA_HEADLESS_TASK_ID).toBe("research");
  expect(captured?.env.ASTRAEA_RESULT_FILE).toBeTruthy();
  expect(captured?.env.MYCOSMOS_AGENT_NAME).toBe("researcher");
});

test("uses the run's custom workspaceDir when set (existing folder, Codex-style)", async () => {
  const custom = join(root, "my-existing-project");
  let captured: AgentProcessSpec | undefined;
  const executor = new AstraeaExecutor({
    rootDir: root,
    astraeaDir: "/opt/astraea",
    processRunner: {
      run: async (spec) => {
        captured = spec;
        writeFileSync(
          spec.env.ASTRAEA_RESULT_FILE,
          JSON.stringify({ taskId: "research", output: "ok", filesWritten: [join(custom, "notes.md")] }),
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    loadAgent: async () => ({ id: "researcher@team-a", name: "researcher", team: "team-a", personality: "" }),
  });

  const ctx = executionContext();
  ctx.run.workspaceDir = custom;
  const result = await executor.execute(ctx);

  expect(captured?.env.MYCOSMOS_WORKSPACE).toBe(custom);
  expect(result.artifactPaths).toEqual(["notes.md"]); // relativized to the custom workspace
});

test("artifacts exclude files outside the workspace (e.g. team inboxes)", async () => {
  let result: Awaited<ReturnType<AstraeaExecutor["execute"]>> | undefined;
  const executor = new AstraeaExecutor({
    rootDir: root,
    astraeaDir: "/opt/astraea",
    processRunner: {
      run: async (spec) => {
        const workspace = spec.env.MYCOSMOS_WORKSPACE;
        const inbox = join(root, "teams", "team-a", "inboxes", "agent-4.json");
        writeFileSync(
          spec.env.ASTRAEA_RESULT_FILE,
          JSON.stringify({ taskId: "research", output: "done", filesWritten: [join(workspace, "report.md"), inbox] }),
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    loadAgent: async () => ({ id: "researcher@team-a", name: "researcher", team: "team-a", personality: "" }),
  });

  result = await executor.execute(executionContext());
  expect(result.artifactPaths).toEqual(["report.md"]); // inbox file dropped
});

test("a failed headless result is classified as a retryable crash", async () => {
  const executor = new AstraeaExecutor({
    rootDir: root,
    astraeaDir: "/opt/astraea",
    processRunner: {
      run: async (spec) => {
        writeFileSync(
          spec.env.ASTRAEA_RESULT_FILE,
          JSON.stringify({ taskId: "research", output: "boom", failed: true }),
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
    loadAgent: async () => ({ id: "researcher@team-a", name: "researcher", team: "team-a", personality: "" }),
  });

  await expect(executor.execute(executionContext())).rejects.toMatchObject({ kind: "crash" });
});

test("a non-zero exit with no result file is a crash", async () => {
  const executor = new AstraeaExecutor({
    rootDir: root,
    astraeaDir: "/opt/astraea",
    processRunner: {
      run: async () => ({ exitCode: 1, stdout: "", stderr: "process crashed" }),
    },
    loadAgent: async () => ({ id: "researcher@team-a", name: "researcher", team: "team-a", personality: "" }),
  });

  await expect(executor.execute(executionContext())).rejects.toMatchObject({
    kind: "crash",
    message: "process crashed",
  });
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
