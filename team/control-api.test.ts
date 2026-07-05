import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleControlRequest } from "./control-api.ts";
import { OrchestrationRuntime } from "./orchestration-runtime.ts";
import type { AgentExecutor } from "./task-runner.ts";
import type { CreateTeamRunInput } from "./orchestration-types.ts";

const TOKEN = "test-token";
const fakeExecutor: AgentExecutor = {
  async execute({ task }) {
    return { summary: `${task.title} done`, artifactPaths: [] };
  },
};

const input: CreateTeamRunInput = {
  team: {
    id: "cosmos",
    name: "Cosmos",
    leadAgentId: "lead@cosmos",
    members: [{ agentId: "lead@cosmos", role: "lead" }],
  },
  objective: "ship it",
  workflow: {
    id: "wf-1",
    version: 1,
    tasks: [
      { id: "a", title: "do it", instructions: "go", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa", status: "pending" },
    ],
  },
};

let root: string;
let server: Server;
let base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-control-"));
  const runtime = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  server = createServer(async (req, res) => {
    if (await handleControlRequest(req, res, runtime, TOKEN)) return;
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

test("rejects requests without the bearer token", async () => {
  const res = await fetch(`${base}/control/runs`);
  expect(res.status).toBe(401);
});

test("full lifecycle over HTTP: create → plan → approve → start → completed", async () => {
  const created = await (await fetch(`${base}/control/runs`, { method: "POST", headers: auth, body: JSON.stringify(input) })).json();
  const runId = created.run.id;
  expect(created.run.status).toBe("draft");

  await fetch(`${base}/control/runs/${runId}/plan`, { method: "POST", headers: auth });
  await fetch(`${base}/control/runs/${runId}/approve`, { method: "POST", headers: auth });
  const started = await (await fetch(`${base}/control/runs/${runId}/start`, { method: "POST", headers: auth })).json();
  expect(started.run.status).toBe("completed");

  const list = await (await fetch(`${base}/control/runs`, { headers: auth })).json();
  expect(list.runs).toHaveLength(1);

  const events = await (await fetch(`${base}/control/events`, { headers: auth })).json();
  expect(events.events.map((e: { type: string }) => e.type)).toContain("team_completed");
});

test("invalid transition returns 400 with a reason", async () => {
  const created = await (await fetch(`${base}/control/runs`, { method: "POST", headers: auth, body: JSON.stringify(input) })).json();
  const res = await fetch(`${base}/control/runs/${created.run.id}/start`, { method: "POST", headers: auth });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/transition/);
});
