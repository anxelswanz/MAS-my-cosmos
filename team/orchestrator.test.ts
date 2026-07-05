import { expect, test } from "bun:test";
import { Orchestrator, type TeamRunStatus } from "./orchestrator.ts";
import type { CreateTeamRunInput } from "./orchestration-types.ts";

test("a team run follows the approval-first lifecycle", () => {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun("team-a");

  expect(run.status).toBe("draft");
  expect(orchestrator.transition(run.id, "planning").status).toBe("planning");
  expect(orchestrator.transition(run.id, "awaiting_approval").status).toBe("awaiting_approval");
  expect(orchestrator.transition(run.id, "running").status).toBe("running");
  expect(orchestrator.transition(run.id, "completed").status).toBe("completed");
});

test("a team cannot skip approval", () => {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun("team-a");

  expect(() => orchestrator.transition(run.id, "running")).toThrow(
    "invalid team run transition: draft -> running",
  );
});

test("only one team can hold the active execution slot", () => {
  const orchestrator = new Orchestrator();
  const first = readyRun(orchestrator, "team-a");
  const second = readyRun(orchestrator, "team-b");

  orchestrator.transition(first.id, "running");

  expect(() => orchestrator.transition(second.id, "running")).toThrow(
    "team team-a already holds the active execution slot",
  );
});

test("a paused team keeps the active execution slot", () => {
  const orchestrator = new Orchestrator();
  const first = readyRun(orchestrator, "team-a");
  const second = readyRun(orchestrator, "team-b");

  orchestrator.transition(first.id, "running");
  orchestrator.transition(first.id, "paused");

  expect(() => orchestrator.transition(second.id, "running")).toThrow(
    "team team-a already holds the active execution slot",
  );
});

test("replanning a paused team keeps the active execution slot", () => {
  const orchestrator = new Orchestrator();
  const first = readyRun(orchestrator, "team-a");
  const second = readyRun(orchestrator, "team-b");

  orchestrator.transition(first.id, "running");
  orchestrator.transition(first.id, "paused");
  orchestrator.transition(first.id, "planning");

  expect(() => orchestrator.transition(second.id, "running")).toThrow(
    "team team-a already holds the active execution slot",
  );
});

test("a terminal team releases the active execution slot", () => {
  const orchestrator = new Orchestrator();
  const first = readyRun(orchestrator, "team-a");
  const second = readyRun(orchestrator, "team-b");

  orchestrator.transition(first.id, "running");
  orchestrator.transition(first.id, "completed");

  expect(orchestrator.transition(second.id, "running").status).toBe("running");
});

test("a run snapshots the team assignment and versioned workflow", () => {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun(teamRunInput("team-a"));

  expect(run.objective).toBe("Research and verify the architecture");
  expect(run.team.leadAgentId).toBe("lead@cosmos");
  expect(run.team.members[1]).toEqual({
    agentId: "researcher@cosmos",
    role: "researcher",
  });
  expect(run.workflow.version).toBe(1);
  expect(run.workflow.tasks[1].dependsOn).toEqual(["research"]);
});

test("restoring a paused run also restores its active execution slot", () => {
  const firstOrchestrator = new Orchestrator();
  const first = readyRun(firstOrchestrator, "team-a");
  firstOrchestrator.transition(first.id, "running");
  firstOrchestrator.transition(first.id, "paused");

  const restored = new Orchestrator(firstOrchestrator.snapshot());
  const second = readyRun(restored, "team-b");

  expect(() => restored.transition(second.id, "running")).toThrow(
    "team team-a already holds the active execution slot",
  );
});

test("the orchestrator vetoes a workflow with a dependency cycle", () => {
  const orchestrator = new Orchestrator();
  const input = teamRunInput("team-a");
  input.workflow.tasks[0].dependsOn = ["verify"];
  const run = orchestrator.createRun(input);

  orchestrator.transition(run.id, "planning");

  expect(() => orchestrator.transition(run.id, "awaiting_approval")).toThrow(
    "workflow contains a dependency cycle",
  );
});

test("the orchestrator vetoes missing dependencies and non-member assignees", () => {
  const orchestrator = new Orchestrator();
  const input = teamRunInput("team-a");
  input.workflow.tasks[0].dependsOn = ["missing"];
  input.workflow.tasks[1].assigneeAgentId = "outsider@cosmos";
  const run = orchestrator.createRun(input);

  orchestrator.transition(run.id, "planning");

  expect(() => orchestrator.transition(run.id, "awaiting_approval")).toThrow(
    "task research depends on missing task missing; task verify is assigned to non-member outsider@cosmos",
  );
});

test("the orchestrator vetoes duplicate task ids", () => {
  const orchestrator = new Orchestrator();
  const input = teamRunInput("team-a");
  input.workflow.tasks[1].id = "research";
  input.workflow.tasks[1].dependsOn = [];
  const run = orchestrator.createRun(input);

  orchestrator.transition(run.id, "planning");

  expect(() => orchestrator.transition(run.id, "awaiting_approval")).toThrow(
    "workflow contains duplicate task id research",
  );
});

test("only root tasks are ready when a workflow starts", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  expect(orchestrator.getReadyTasks(run.id).map((task) => task.id)).toEqual(["research"]);
});

test("completing a task unlocks its dependants", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  expect(orchestrator.startTask(run.id, "research").status).toBe("running");
  expect(orchestrator.completeTask(run.id, "research").status).toBe("completed");
  expect(orchestrator.getReadyTasks(run.id).map((task) => task.id)).toEqual(["verify"]);
});

test("a task cannot start before its dependencies complete", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  expect(() => orchestrator.startTask(run.id, "verify")).toThrow(
    "task verify is not ready",
  );
});

test("task execution is unavailable until the team is running", () => {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun(teamRunInput("team-a"));

  expect(() => orchestrator.startTask(run.id, "research")).toThrow(
    "team run must be running to start tasks",
  );
});

test("a running task can fail without unlocking its dependants", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  orchestrator.startTask(run.id, "research");

  expect(orchestrator.failTask(run.id, "research").status).toBe("failed");
  expect(orchestrator.getReadyTasks(run.id)).toEqual([]);
});

test("the workflow is complete only after every task completes", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  orchestrator.startTask(run.id, "research");
  orchestrator.completeTask(run.id, "research");
  expect(orchestrator.isWorkflowComplete(run.id)).toBe(false);

  orchestrator.startTask(run.id, "verify");
  orchestrator.completeTask(run.id, "verify");
  expect(orchestrator.isWorkflowComplete(run.id)).toBe(true);
});

test("reopening a cancelled run keeps completed tasks and re-runs the rest", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();
  orchestrator.startTask(run.id, "research");
  orchestrator.completeTask(run.id, "research");
  orchestrator.transition(run.id, "cancelled");

  const reopened = orchestrator.reopen(run.id);

  expect(reopened.status).toBe("paused");
  const byId = new Map(reopened.workflow.tasks.map((t) => [t.id, t]));
  expect(byId.get("research")!.status).toBe("completed"); // done work preserved
  expect(byId.get("verify")!.status).toBe("pending"); // remainder ready to resume
  // A reopened run can be started again on top of the prior progress.
  expect(orchestrator.transition(run.id, "running").status).toBe("running");
  expect(orchestrator.getReadyTasks(run.id).map((t) => t.id)).toEqual(["verify"]);
});

test("reopening resets a stuck/failed task so resume retries it with a fresh budget", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();
  orchestrator.startTask(run.id, "research");
  orchestrator.recordTaskFailure(run.id, "research", { kind: "crash", message: "boom" });
  orchestrator.transition(run.id, "failed");

  const research = orchestrator.reopen(run.id).workflow.tasks.find((t) => t.id === "research")!;
  expect(research.status).toBe("pending");
  expect(research.attempts).toBe(0);
  expect(research.lastError).toBeUndefined();
});

test("reopen is a no-op for a non-terminal run", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();
  orchestrator.transition(run.id, "paused");
  expect(orchestrator.reopen(run.id).status).toBe("paused");
});

test("removeRun forgets a stopped run and frees the slot for others", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();
  orchestrator.transition(run.id, "cancelled");

  expect(orchestrator.removeRun(run.id).id).toBe(run.id);
  expect(orchestrator.snapshot()).toEqual([]);
  expect(() => orchestrator.getRun(run.id)).toThrow("unknown team run");
});

test("removeRun refuses to delete a run that holds the active execution slot", () => {
  const orchestrator = runningOrchestrator();
  const [run] = orchestrator.snapshot();

  expect(() => orchestrator.removeRun(run.id)).toThrow(
    "cannot delete a running run — pause or cancel it first",
  );
});

function readyRun(orchestrator: Orchestrator, teamId: string) {
  const run = orchestrator.createRun(teamId);
  for (const status of ["planning", "awaiting_approval"] satisfies TeamRunStatus[]) {
    orchestrator.transition(run.id, status);
  }
  return run;
}

function runningOrchestrator(): Orchestrator {
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun(teamRunInput("team-a"));
  orchestrator.transition(run.id, "planning");
  orchestrator.transition(run.id, "awaiting_approval");
  orchestrator.transition(run.id, "running");
  return orchestrator;
}

function teamRunInput(teamId: string): CreateTeamRunInput {
  return {
    team: {
      id: teamId,
      name: "Architecture team",
      leadAgentId: "lead@cosmos",
      members: [
        { agentId: "lead@cosmos", role: "lead" },
        { agentId: "researcher@cosmos", role: "researcher" },
      ],
    },
    objective: "Research and verify the architecture",
    workflow: {
      id: "workflow-1",
      version: 1,
      tasks: [
        {
          id: "research",
          title: "Research",
          instructions: "Inspect the architecture",
          assigneeAgentId: "researcher@cosmos",
          dependsOn: [],
          decision: "fa",
          status: "pending",
        },
        {
          id: "verify",
          title: "Verify",
          instructions: "Verify the findings",
          assigneeAgentId: "lead@cosmos",
          dependsOn: ["research"],
          decision: "fa",
          status: "pending",
        },
      ],
    },
  };
}
