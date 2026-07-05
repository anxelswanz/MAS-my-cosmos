import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationRuntime } from "./orchestration-runtime.ts";
import type { AgentExecutor } from "./task-runner.ts";
import type { CommandRunner, CommandVerdict } from "./command-runner.ts";
import type { LLMClient } from "./planner.ts";

let root: string;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), "mycosmos-scrum-"))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const AGENTS = [
  { id: "planner@cosmos", name: "planner" },
  { id: "coder@cosmos", name: "coder" },
  { id: "qa@cosmos", name: "qa" },
];

const PLAN = {
  backlog: [
    { title: "feature A", priority: 1 },
    { title: "feature B", priority: 2 },
  ],
  sprints: [
    { name: "S1", goal: "do A", deliverables: ["A works"], backlogTitles: ["feature A"], generator: "coder" },
    { name: "S2", goal: "do B", deliverables: ["B works"], backlogTitles: ["feature B"], generator: "coder" },
  ],
};

// Fake LLM: role-caster assigns 1P/1E/rest-generators; the sprint "meetings" answer by role.
function fakeLLM(overrides: { evalAgrees?: boolean } = {}): LLMClient {
  return {
    async complete({ system }) {
      if (system.includes("Scrum role-caster")) {
        return JSON.stringify({ teamName: "Squad", roles: { planner: "planner@cosmos", evaluator: "qa@cosmos", generators: ["coder@cosmos"] } });
      }
      if (system.includes("You are the Generator")) return JSON.stringify({ definitionOfDone: "tests pass", acceptanceCriteria: "run tests", verifyCommand: "true" });
      if (system.includes("you OWN acceptance")) return JSON.stringify({ agreed: overrides.evalAgrees ?? true, acceptanceCriteria: "run tests", verifyCommand: "true", objection: "" });
      if (system.includes("command FAILED")) return JSON.stringify({ feedback: "fix it" });
      if (system.includes("You are the Planner")) return JSON.stringify({ goal: "smaller", deliverables: ["A minimally works"] });
      return "{}";
    },
  };
}

// The Planner "agent" writes plan.json into the shared workspace (team id = cosmos).
function planningExecutor(builds?: string[]): AgentExecutor {
  return {
    async execute({ task }) {
      if (task.id === "planning") {
        const ws = join(root, "teams", "cosmos", "workspace");
        await mkdir(ws, { recursive: true });
        await writeFile(join(ws, "plan.json"), JSON.stringify(PLAN), "utf-8");
        return { summary: "planned", artifactPaths: ["plan.json"] };
      }
      builds?.push(task.id);
      return { summary: "built", artifactPaths: [] };
    },
  };
}

const passRunner: CommandRunner = { async run() { return { passed: true, exitCode: 0, output: "ok" }; } };

async function planned(rt: OrchestrationRuntime) {
  const run = await rt.proposeRun({ objective: "build a thing", agents: AGENTS, mode: "scrum" });
  await rt.requestApproval(run.id);
  return run;
}

test("propose assigns roles only; the Planner agent builds the backlog live after Start", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: planningExecutor(), llm: fakeLLM(), commandRunner: passRunner });
  const run = await planned(rt);
  expect(run.mode).toBe("scrum");
  // No backlog before Start — the Planner produces it live.
  expect(run.scrum?.backlog.length).toBe(0);
  expect(run.scrum?.sprints.length).toBe(0);
  expect(run.team.members.map((m) => m.role).sort()).toEqual(["evaluator", "generator", "planner"]);

  const done = await rt.start(run.id);
  expect(done.status).toBe("completed");
  expect(done.scrum?.backlog.length).toBe(2);
  expect(done.scrum?.sprints.length).toBe(2);
  expect(done.scrum?.sprints.every((s) => s.status === "done")).toBe(true);
  expect(done.scrum?.sprints[0].assigneeGeneratorId).toBe("coder@cosmos");
  expect(done.scrum?.backlog.every((b) => b.status === "done")).toBe(true);
});

test("failing verdict feeds back and re-builds until it passes", async () => {
  let calls = 0;
  const flaky: CommandRunner = {
    async run(): Promise<CommandVerdict> {
      calls++;
      return calls === 1 ? { passed: false, exitCode: 1, output: "boom" } : { passed: true, exitCode: 0, output: "ok" };
    },
  };
  const builds: string[] = [];
  const rt = await OrchestrationRuntime.create({ root, executor: planningExecutor(builds), llm: fakeLLM(), commandRunner: flaky });
  const run = await planned(rt);
  const done = await rt.start(run.id);
  expect(done.status).toBe("completed");
  expect(builds.filter((id) => id.startsWith("s1-build")).length).toBe(2);
});

test("no agreement re-plans, then blocks after the budget", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: planningExecutor(), llm: fakeLLM({ evalAgrees: false }), commandRunner: passRunner });
  const run = await planned(rt);
  const out = await rt.start(run.id);
  expect(out.status).toBe("paused");
  expect(out.scrum?.sprints[0].status).toBe("blocked");
});
