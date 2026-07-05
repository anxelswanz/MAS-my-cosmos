import { expect, test } from "bun:test";
import { Planner, extractJson, proposalToRunInput, type LLMClient, type TeamProposal } from "./planner.ts";
import { validateWorkflow } from "./workflow.ts";
import { Orchestrator } from "./orchestrator.ts";

const proposal: TeamProposal = {
  objective: "build login",
  leadAgentId: "lead@cosmos",
  members: [
    { agentId: "lead@cosmos", role: "lead" },
    { agentId: "researcher@cosmos", role: "researcher" },
  ],
  workflow: {
    version: 1,
    tasks: [
      { id: "a", title: "research", instructions: "research auth", assigneeAgentId: "researcher@cosmos", dependsOn: [], decision: "fa" },
      { id: "b", title: "build", instructions: "implement", assigneeAgentId: "lead@cosmos", dependsOn: ["a"], decision: "fa" },
    ],
  },
};

const fakeLLM = (out: string): LLMClient => ({ async complete() { return out; } });

test("extractJson pulls a JSON object out of chatty output", () => {
  const parsed = extractJson('sure, here you go:\n{"a":1}\nhope that helps') as { a: number };
  expect(parsed.a).toBe(1);
});

test("planner parses a proposal and it converts to a valid runnable input", async () => {
  const planner = new Planner(fakeLLM(`blah ${JSON.stringify(proposal)} done`));
  const result = await planner.propose({
    objective: "build login",
    agents: [
      { id: "lead@cosmos", name: "lead" },
      { id: "researcher@cosmos", name: "researcher" },
    ],
  });
  expect(result.leadAgentId).toBe("lead@cosmos");

  const input = proposalToRunInput(result);
  const run = new Orchestrator().createRun(input);
  expect(validateWorkflow(run)).toEqual([]); // Controller accepts it
  expect(run.workflow.tasks.every((t) => t.status === "pending")).toBe(true);
});

test("a proposal assigning a non-member is rejected by the Controller", async () => {
  const bad = structuredClone(proposal);
  bad.workflow.tasks[0].assigneeAgentId = "stranger@cosmos";
  const planner = new Planner(fakeLLM(JSON.stringify(bad)));
  const result = await planner.propose({ objective: "x", agents: [{ id: "lead@cosmos", name: "lead" }] });
  const run = new Orchestrator().createRun(proposalToRunInput(result));
  expect(validateWorkflow(run).length).toBeGreaterThan(0);
});

test("planner throws on malformed output", async () => {
  const planner = new Planner(fakeLLM("no json here"));
  await expect(planner.propose({ objective: "x", agents: [] })).rejects.toThrow(/JSON/);
});
