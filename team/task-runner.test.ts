import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "./orchestrator.ts";
import { TeamStore } from "./store.ts";
import {
  AgentExecutionError,
  TaskRunner,
  type AgentExecutor,
} from "./task-runner.ts";

let root: string;
let store: TeamStore;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-runner-"));
  store = new TeamStore(root);
  await store.createTeam("team-a", { leader: "lead@team-a" });
  await store.addMember("team-a", {
    agentId: "lead@team-a",
    name: "lead",
    agentType: "lead",
    prompt: "lead",
  });
  await store.addMember("team-a", {
    agentId: "researcher@team-a",
    name: "researcher",
    agentType: "researcher",
    prompt: "research",
  });
  await store.addMember("team-a", {
    agentId: "verifier@team-a",
    name: "verifier",
    agentType: "verifier",
    prompt: "verify",
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("a successful task stores its result and hands artifacts to downstream assignees", async () => {
  const orchestrator = runningOrchestrator();
  const runner = new TaskRunner(orchestrator, store, { wait: async () => {} });
  const executor: AgentExecutor = {
    execute: async () => ({
      summary: "Architecture research completed",
      artifactPaths: ["research/architecture.md"],
    }),
  };
  const [run] = orchestrator.snapshot();

  await runner.runTask(run.id, "research", executor);

  const task = orchestrator.getRun(run.id).workflow.tasks[0];
  expect(task.status).toBe("completed");
  expect(task.attempts).toBe(1);
  expect(task.result?.artifactPaths).toEqual(["research/architecture.md"]);

  const [handoff] = await store.readInbox("team-a", "verifier");
  expect(handoff.from).toBe("researcher");
  expect(handoff.summary).toBe("Architecture research completed");
  expect(handoff.body).toContain("research/architecture.md");
});

test("transient failures retry twice before succeeding", async () => {
  const orchestrator = runningOrchestrator();
  const runner = new TaskRunner(orchestrator, store, { wait: async () => {} });
  let calls = 0;
  const executor: AgentExecutor = {
    execute: async () => {
      calls++;
      if (calls < 3) throw new AgentExecutionError("transient", "temporary outage");
      return { summary: "Research completed after retry", artifactPaths: [] };
    },
  };
  const [run] = orchestrator.snapshot();

  await runner.runTask(run.id, "research", executor);

  const task = orchestrator.getRun(run.id).workflow.tasks[0];
  expect(calls).toBe(3);
  expect(task.attempts).toBe(3);
  expect(task.status).toBe("completed");
});

test("a permission failure fails the task and pauses the team without retrying", async () => {
  const orchestrator = runningOrchestrator();
  const runner = new TaskRunner(orchestrator, store, { wait: async () => {} });
  let calls = 0;
  const executor: AgentExecutor = {
    execute: async () => {
      calls++;
      throw new AgentExecutionError("permission", "filesystem permission required");
    },
  };
  const [run] = orchestrator.snapshot();

  await expect(runner.runTask(run.id, "research", executor)).rejects.toThrow(
    "filesystem permission required",
  );

  const restored = orchestrator.getRun(run.id);
  expect(calls).toBe(1);
  expect(restored.status).toBe("paused");
  expect(restored.workflow.tasks[0].status).toBe("failed");
  expect(restored.workflow.tasks[0].lastError?.kind).toBe("permission");
});

test("a mailbox failure does not re-execute an already completed task", async () => {
  const orchestrator = runningOrchestrator();
  let calls = 0;
  const runner = new TaskRunner(
    orchestrator,
    {
      sendMessage: async () => {
        throw new Error("mailbox unavailable");
      },
    },
    { wait: async () => {} },
  );
  const executor: AgentExecutor = {
    execute: async () => {
      calls++;
      return { summary: "Architecture research completed", artifactPaths: [] };
    },
  };
  const [run] = orchestrator.snapshot();

  await expect(runner.runTask(run.id, "research", executor)).rejects.toThrow(
    "mailbox unavailable",
  );

  expect(calls).toBe(1);
  expect(orchestrator.getRun(run.id).workflow.tasks[0].status).toBe("completed");
});

test("task state changes are checkpointed before and after execution", async () => {
  const orchestrator = runningOrchestrator();
  const checkpoints: Array<{ status: string; taskStatus: string; attempts: number }> = [];
  const runner = new TaskRunner(orchestrator, store, {
    wait: async () => {},
    checkpoint: {
      saveRun: async (run) => {
        checkpoints.push({
          status: run.status,
          taskStatus: run.workflow.tasks[0].status,
          attempts: run.workflow.tasks[0].attempts ?? 0,
        });
      },
    },
  });
  const [run] = orchestrator.snapshot();

  await runner.runTask(run.id, "research", {
    execute: async () => ({ summary: "Research completed", artifactPaths: [] }),
  });

  expect(checkpoints).toEqual([
    { status: "running", taskStatus: "running", attempts: 0 },
    { status: "running", taskStatus: "running", attempts: 1 },
    { status: "running", taskStatus: "completed", attempts: 1 },
  ]);
});

function runningOrchestrator(): Orchestrator {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun({
    team: {
      id: "team-a",
      name: "Team A",
      leadAgentId: "lead@team-a",
      members: [
        { agentId: "lead@team-a", role: "lead" },
        { agentId: "researcher@team-a", role: "researcher" },
        { agentId: "verifier@team-a", role: "verifier" },
      ],
    },
    objective: "Research and verify",
    workflow: {
      id: "workflow-1",
      version: 1,
      tasks: [
        {
          id: "research",
          title: "Research",
          instructions: "Research the architecture",
          assigneeAgentId: "researcher@team-a",
          dependsOn: [],
          decision: "fa",
          status: "pending",
        },
        {
          id: "verify",
          title: "Verify",
          instructions: "Verify the research",
          assigneeAgentId: "verifier@team-a",
          dependsOn: ["research"],
          decision: "fa",
          status: "pending",
        },
      ],
    },
  });
  orchestrator.transition(run.id, "planning");
  orchestrator.transition(run.id, "awaiting_approval");
  orchestrator.transition(run.id, "running");
  return orchestrator;
}
