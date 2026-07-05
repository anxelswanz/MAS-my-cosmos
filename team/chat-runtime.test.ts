import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationRuntime } from "./orchestration-runtime.ts";
import type { AgentExecutor } from "./task-runner.ts";
import type { CreateTeamRunInput } from "./orchestration-types.ts";

let root: string;
const ran: string[] = [];

const fakeExecutor: AgentExecutor = {
  async execute({ task }) {
    ran.push(task.id);
    return { summary: `${task.title} done`, artifactPaths: [] };
  },
};

// A gated executor: task "a" blocks on a promise the test releases, so the run stays "running"
// long enough to inject chat work while an agent is genuinely busy.
function gatedExecutor(gate: Promise<void>): AgentExecutor {
  let held = false;
  return {
    async execute({ task }) {
      ran.push(task.id);
      if (task.id === "a" && !held) {
        held = true;
        await gate;
      }
      return { summary: `${task.title} done`, artifactPaths: [] };
    },
  };
}

const input: CreateTeamRunInput = {
  team: {
    id: "cosmos",
    name: "Cosmos",
    leadAgentId: "lead@cosmos",
    members: [
      { agentId: "lead@cosmos", role: "lead" },
      { agentId: "worker@cosmos", role: "worker" },
    ],
  },
  objective: "build the thing",
  workflow: {
    id: "wf-1",
    version: 1,
    tasks: [
      { id: "a", title: "research", instructions: "do research", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa", status: "pending" },
      { id: "b", title: "verify", instructions: "verify it", assigneeAgentId: "worker@cosmos", dependsOn: ["a"], decision: "fa", status: "pending" },
    ],
  },
};

async function waitUntil(pred: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-chat-"));
  ran.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function startedRun(rt: OrchestrationRuntime) {
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  return run;
}

test("chat dispatch into a RUNNING run is picked up by the live scheduler", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const rt = await OrchestrationRuntime.create({ root, executor: gatedExecutor(gate), chatDbPath: ":memory:" });
  const run = await startedRun(rt);
  const done = rt.start(run.id); // "a" begins and blocks on the gate

  await waitUntil(() => rt.getRun(run.id).workflow.tasks.find((t) => t.id === "a")?.status === "running");
  const produced = await rt.sendChat(run.id, { body: "@helper 收尾整理", mentions: [{ name: "helper", agentId: "helper@cosmos" }] });
  // the human line + a system confirmation
  expect(produced[0].kind).toBe("user");
  expect(produced.some((m) => m.kind === "system")).toBe(true);

  release();
  await done;

  const final = rt.getRun(run.id);
  expect(final.status).toBe("completed");
  expect(final.team.members.some((m) => m.agentId === "helper@cosmos")).toBe(true);
  const chatTask = final.workflow.tasks.find((t) => t.id.startsWith("chat-"));
  expect(chatTask?.assigneeAgentId).toBe("helper@cosmos");
  expect(chatTask?.status).toBe("completed");
});

test("chat dispatch into a COMPLETED run reopens it and runs the new task", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, chatDbPath: ":memory:" });
  const run = await startedRun(rt);
  await rt.start(run.id);
  expect(rt.getRun(run.id).status).toBe("completed");

  const produced = await rt.sendChat(run.id, { body: "@helper 再补一版", mentions: [{ name: "helper", agentId: "helper@cosmos" }] });
  expect(produced.some((m) => m.kind === "system")).toBe(true);

  await waitUntil(() => {
    const r = rt.getRun(run.id);
    const ct = r.workflow.tasks.find((t) => t.id.startsWith("chat-"));
    return r.status === "completed" && ct?.status === "completed";
  });
  const chatTask = rt.getRun(run.id).workflow.tasks.find((t) => t.id.startsWith("chat-"));
  expect(chatTask?.assigneeAgentId).toBe("helper@cosmos");
});

test("@busy agent gets a live-status auto-reply naming its current task", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const rt = await OrchestrationRuntime.create({ root, executor: gatedExecutor(gate), chatDbPath: ":memory:" });
  const run = await startedRun(rt);
  const done = rt.start(run.id);

  await waitUntil(() => rt.getRun(run.id).workflow.tasks.find((t) => t.id === "a")?.status === "running");
  const produced = await rt.sendChat(run.id, { body: "@lead 现在到哪一步了", mentions: [{ name: "lead", agentId: "lead@cosmos" }] });

  const reply = produced.find((m) => m.kind === "agent");
  expect(reply?.author).toBe("lead");
  expect(reply?.body).toContain("正在做「research」");

  // the message also lands in lead's inbox (queued for the running agent to read next)
  const persisted = rt.getChat(run.id);
  expect(persisted.some((m) => m.kind === "user")).toBe(true);

  release();
  await done;
});
