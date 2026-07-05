import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestrationRuntime } from "./orchestration-runtime.ts";
import { TeamStore } from "./store.ts";
import type { AgentExecutor } from "./task-runner.ts";
import type { CreateTeamRunInput } from "./orchestration-types.ts";

let root: string;

// Deterministic executor — no astraea/LLM. Records the order tasks ran.
const ran: string[] = [];
const fakeExecutor: AgentExecutor = {
  async execute({ task }) {
    ran.push(task.id);
    return { summary: `${task.title} done`, artifactPaths: [`out/${task.id}.md`] };
  },
};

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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-runtime-"));
  ran.length = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("approval-first run executes the DAG in dependency order and completes", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  expect(run.status).toBe("draft");

  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  const finished = await rt.start(run.id);

  // b waited for a; the lead then runs one final memory-reduce pass (centralized team memory).
  expect(ran).toEqual(["a", "b", "__team_memory_reduce"]);
  expect(finished.status).toBe("completed");
  expect(finished.workflow.tasks.every((t) => t.status === "completed")).toBe(true);
});

test("pause interrupts the in-flight agent, reverts its task to pending, and resume finishes", async () => {
  let calls = 0;
  let firstRunning!: () => void;
  const firstRunningP = new Promise<void>((res) => (firstRunning = res));
  // Executor honours the abort signal: the first task hangs until aborted (→ rejects);
  // later calls (resume) resolve normally.
  const interruptible: AgentExecutor = {
    execute: ({ signal }) =>
      new Promise((resolve, reject) => {
        calls++;
        if (calls === 1) {
          firstRunning();
          signal.addEventListener("abort", () => reject(new Error("killed")), { once: true });
        } else {
          resolve({ summary: "done", artifactPaths: [] });
        }
      }),
  };

  const rt = await OrchestrationRuntime.create({ root, executor: interruptible });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  void rt.start(run.id); // task "a" begins and hangs
  await firstRunningP;

  await rt.pause(run.id);
  await new Promise((r) => setTimeout(r, 15)); // let the abort propagate + task reset settle

  const paused = rt.getRun(run.id);
  expect(paused.status).toBe("paused");
  expect(paused.workflow.tasks.find((t) => t.id === "a")?.status).toBe("pending"); // resumable

  const finished = await rt.start(run.id); // resume → re-runs "a", then "b"
  expect(finished.status).toBe("completed");
  expect(finished.workflow.tasks.every((t) => t.status === "completed")).toBe(true);
});

test("start refuses to skip approval", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await expect(rt.start(run.id)).rejects.toThrow(/transition/);
});

test("requestApproval rejects an invalid workflow (cycle)", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const bad = structuredClone(input);
  bad.workflow.tasks[0].dependsOn = ["b"]; // a<->b cycle
  const run = await rt.createRun(bad);
  await rt.plan(run.id);
  await expect(rt.requestApproval(run.id)).rejects.toThrow(/workflow/i);
});

test("completed tasks send a handoff to the downstream assignee's mailbox", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  await rt.start(run.id);

  const inbox = await new TeamStore(root).readInbox("cosmos", "worker");
  expect(inbox.length).toBeGreaterThan(0);
  expect(inbox[0].from).toBe("lead");
});

test("lifecycle emits sequenced events for the activity dock", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  await rt.start(run.id);

  const events = rt.getEvents();
  const types = events.map((e) => e.type);
  expect(types).toContain("team_created");
  expect(types).toContain("team_started");
  expect(types).toContain("team_completed");
  // task lifecycle is now a readable collaboration log: started → handoff → done
  expect(types).toContain("started");
  expect(types).toContain("handoff");
  expect(types).toContain("done");

  // the handoff carries machine-readable routing for the agent edge: lead → worker
  const handoff = events.find((e) => e.kind === "handoff");
  expect(handoff?.actor).toBe("lead@cosmos");
  expect(handoff?.target).toBe("worker@cosmos");
  expect(handoff?.summary).toContain("移交给 @worker");

  // getEvents(since) is incremental
  const all = rt.getEvents();
  expect(rt.getEvents(all.length)).toEqual([]);
});

test("proposeRun auto-plans a team+workflow from a goal, ready to review then run", async () => {
  const proposalJson = JSON.stringify({
    objective: "ship login",
    leadAgentId: "lead@cosmos",
    members: [{ agentId: "lead@cosmos", role: "lead" }],
    workflow: { version: 1, tasks: [{ id: "t1", title: "do", instructions: "go", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa" }] },
  });
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    llm: { async complete() { return proposalJson; } },
  });
  const run = await rt.proposeRun({
    objective: "ship login",
    agents: [{ id: "lead@cosmos", name: "lead" }],
  });
  expect(run.status).toBe("planning");
  expect(run.team.leadAgentId).toBe("lead@cosmos");
  expect(run.workflow.tasks).toHaveLength(1);

  // proposal flows straight into the same approve → start path
  await rt.requestApproval(run.id);
  const done = await rt.start(run.id);
  expect(done.status).toBe("completed");
});

test("updateWorkflow edits the DAG and bumps version when not running", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  const edited = await rt.updateWorkflow(run.id, [
    { id: "a", title: "research", instructions: "x", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa", status: "pending" },
  ]);
  expect(edited.workflow.version).toBe(2);
  expect(edited.workflow.tasks).toHaveLength(1);
});

test("updateWorkflow is rejected while running", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  // move to running but don't let it complete instantly: use a blocking executor
  const blocked = await OrchestrationRuntime.create({
    root,
    executor: { execute: () => new Promise(() => {}) },
  });
  const r2 = await blocked.createRun(input);
  await blocked.plan(r2.id);
  await blocked.requestApproval(r2.id);
  void blocked.start(r2.id); // starts running, first task hangs
  await new Promise((r) => setTimeout(r, 20));
  await expect(blocked.updateWorkflow(r2.id, [])).rejects.toThrow(/running/);
});

test("proposeRun surfaces candidate members and confirming one creates a copied agent", async () => {
  // seed a source agent to copy from
  const { AgentStore } = await import("./agent-store.ts");
  await new AgentStore(root).saveAgent({
    id: "researcher@cosmos", name: "researcher", team: "cosmos", avatar: "", backend: "astraea",
    provider: "anthropic", model: "claude-sonnet-5", personality: "p", memory: "notes", x: 0, y: 0,
  });

  const proposalJson = JSON.stringify({
    objective: "ship X",
    leadAgentId: "researcher@cosmos",
    members: [
      { agentId: "researcher@cosmos", role: "lead" },
      { createFromAgentId: "researcher@cosmos", proposedName: "verifier", role: "verifier", reason: "need QA" },
    ],
    workflow: { version: 1, tasks: [
      { id: "a", title: "research", instructions: "", assigneeAgentId: "researcher@cosmos", dependsOn: [], decision: "fa" },
      { id: "b", title: "verify", instructions: "", assigneeAgentId: "verifier@cosmos", dependsOn: ["a"], decision: "fa" },
    ] },
  });
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: { async complete() { return proposalJson; } } });
  const run = await rt.proposeRun({ objective: "ship X", agents: [{ id: "researcher@cosmos", name: "researcher" }] });

  expect(run.proposedMembers).toHaveLength(1);
  expect(run.proposedMembers![0].tentativeId).toBe("verifier@cosmos");

  // cannot approve while a candidate is unresolved
  await expect(rt.requestApproval(run.id)).rejects.toThrow(/proposed/);

  // confirm → copies the agent, becomes a real member, task reassigned
  const confirmed = await rt.confirmProposedMember(run.id, "verifier@cosmos");
  expect(confirmed.proposedMembers ?? []).toHaveLength(0);
  expect(confirmed.team.members.map((m) => m.agentId)).toContain("verifier@cosmos");
  const created = await new AgentStore(root).readAgent("verifier@cosmos");
  expect(created.personality).toBe("p"); // inherited

  // now it validates + runs
  await rt.requestApproval(run.id);
  const done = await rt.start(run.id);
  expect(done.status).toBe("completed");
});

test("rejecting a candidate drops it and its tasks", async () => {
  const proposalJson = JSON.stringify({
    objective: "x",
    leadAgentId: "lead@cosmos",
    members: [
      { agentId: "lead@cosmos", role: "lead" },
      { createFromAgentId: "lead@cosmos", proposedName: "extra", role: "helper" },
    ],
    workflow: { version: 1, tasks: [
      { id: "a", title: "t", instructions: "", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa" },
      { id: "b", title: "t2", instructions: "", assigneeAgentId: "extra@cosmos", dependsOn: ["a"], decision: "fa" },
    ] },
  });
  const { AgentStore } = await import("./agent-store.ts");
  await new AgentStore(root).saveAgent({
    id: "lead@cosmos", name: "lead", team: "cosmos", avatar: "", backend: "astraea",
    provider: "anthropic", model: "m", personality: "", memory: "session", x: 0, y: 0,
  });
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: { async complete() { return proposalJson; } } });
  const run = await rt.proposeRun({ objective: "x", agents: [{ id: "lead@cosmos", name: "lead" }] });
  const after = await rt.rejectProposedMember(run.id, "extra@cosmos");
  expect(after.proposedMembers ?? []).toHaveLength(0);
  expect(after.workflow.tasks.map((t) => t.id)).toEqual(["a"]); // task b (assigned to rejected) removed
});

test("proposeRun normalizes bare agent ids from the LLM to name@team (fixes team id + assignee)", async () => {
  // LLM returns BARE names (no @team) — the common failure that made teamId "team" and
  // the executor read agent-3.json.
  const proposalJson = JSON.stringify({
    objective: "x",
    leadAgentId: "agent-3",
    members: [{ agentId: "agent-3", role: "lead" }],
    workflow: { version: 1, tasks: [{ id: "t1", title: "do", instructions: "go", assigneeAgentId: "agent-3", dependsOn: [], decision: "fa" }] },
  });
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    plannerFactory: () => ({ async complete() { return proposalJson; } }),
  });
  const run = await rt.proposeRun({
    objective: "x",
    agents: [{ id: "agent-3@cosmos", name: "agent-3" }],
    planner: { provider: "anthropic", apiKey: "sk" },
  });
  expect(run.team.id).toBe("cosmos"); // not "team"
  expect(run.team.leadAgentId).toBe("agent-3@cosmos");
  expect(run.workflow.tasks[0].assigneeAgentId).toBe("agent-3@cosmos");
});

test("proposeRun adds the lead/assignees as members so a single-agent plan validates", async () => {
  // LLM assigns every task to the lead but omits it from `members` — must still validate.
  const proposalJson = JSON.stringify({
    objective: "debate",
    leadAgentId: "agent-3",
    members: [],
    workflow: { version: 1, tasks: [
      { id: "a", title: "正方立论", instructions: "", assigneeAgentId: "agent-3", dependsOn: [], decision: "fa" },
      { id: "b", title: "结论", instructions: "", assigneeAgentId: "agent-3", dependsOn: ["a"], decision: "fa" },
    ] },
  });
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    plannerFactory: () => ({ async complete() { return proposalJson; } }),
  });
  const run = await rt.proposeRun({
    objective: "debate",
    agents: [{ id: "agent-3@cosmos", name: "agent-3" }],
    planner: { provider: "anthropic", apiKey: "sk" },
  });
  expect(run.team.members.map((m) => m.agentId)).toContain("agent-3@cosmos");
  // validates + approves without "non-member" errors
  await rt.requestApproval(run.id);
  expect(rt.getRun(run.id).status).toBe("awaiting_approval");
});

test("requestApproval is idempotent (approving an already-approved run is a no-op)", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  // second approval must not throw awaiting_approval -> awaiting_approval
  const again = await rt.requestApproval(run.id);
  expect(again.status).toBe("awaiting_approval");
});

test("cancel releases the execution slot so another team can start", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  // first run: pause it mid-flight so it keeps the slot (by design)
  const blocked = await OrchestrationRuntime.create({ root, executor: { execute: () => new Promise(() => {}) } });
  const r1 = await blocked.createRun(input);
  await blocked.plan(r1.id);
  await blocked.requestApproval(r1.id);
  void blocked.start(r1.id);
  await new Promise((r) => setTimeout(r, 20));
  await blocked.pause(r1.id);
  expect(blocked.getRun(r1.id).holdsExecutionSlot).toBe(true);

  // cancel frees the slot
  const cancelled = await blocked.cancel(r1.id);
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.holdsExecutionSlot).toBe(false);
  void rt;
});

test("proposeRun without an LLM configured throws", async () => {
  // point the astraea fallback at a path that doesn't exist so nothing is configured
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    astraeaEnvPath: join(root, "no-such.env"),
  });
  await expect(rt.proposeRun({ objective: "x", agents: [] })).rejects.toThrow(/planner/i);
});

test("proposeRun falls back to the global astraea .env when no agent key is supplied", async () => {
  const { writeFileSync } = await import("node:fs");
  const envPath = join(root, ".astraea.env");
  writeFileSync(envPath, "PROVIDER=deepseek\nDEEPSEEK_API_KEY=sk-global\nDEEPSEEK_MODEL=deepseek-v4-pro\n");
  const proposalJson = JSON.stringify({
    objective: "x",
    leadAgentId: "lead@cosmos",
    members: [{ agentId: "lead@cosmos", role: "lead" }],
    workflow: { version: 1, tasks: [{ id: "t1", title: "do", instructions: "go", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa" }] },
  });
  let seen: unknown = null;
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    astraeaEnvPath: envPath,
    plannerFactory: (creds) => { seen = creds; return { async complete() { return proposalJson; } }; },
  });
  // no per-call planner creds, no default llm → must read the global astraea config
  const run = await rt.proposeRun({ objective: "x", agents: [{ id: "lead@cosmos", name: "lead" }] });
  expect(seen).toEqual({ provider: "deepseek", apiKey: "sk-global", model: "deepseek-v4-pro" });
  expect(run.status).toBe("planning");
});

test("proposeRun builds the planner from per-call credentials (lead agent's provider/model/key)", async () => {
  const proposalJson = JSON.stringify({
    objective: "x",
    leadAgentId: "lead@cosmos",
    members: [{ agentId: "lead@cosmos", role: "lead" }],
    workflow: { version: 1, tasks: [{ id: "t1", title: "do", instructions: "go", assigneeAgentId: "lead@cosmos", dependsOn: [], decision: "fa" }] },
  });
  let seen: unknown = null;
  const rt = await OrchestrationRuntime.create({
    root,
    executor: fakeExecutor,
    // no default llm — the credentials come with the request instead
    plannerFactory: (creds) => {
      seen = creds;
      return { async complete() { return proposalJson; } };
    },
  });
  const run = await rt.proposeRun({
    objective: "x",
    agents: [{ id: "lead@cosmos", name: "lead" }],
    planner: { provider: "anthropic", model: "claude-opus-4-8", apiKey: "sk-lead" },
  });
  expect(seen).toEqual({ provider: "anthropic", model: "claude-opus-4-8", apiKey: "sk-lead" });
  expect(run.status).toBe("planning");
  expect(run.team.leadAgentId).toBe("lead@cosmos");
});

test("run state is persisted and reloaded by a fresh runtime", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  await rt.start(run.id);

  const reloaded = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  expect(reloaded.getRun(run.id).status).toBe("completed");
});

test("continueRun re-opens a cancelled run and finishes the remaining tasks on the same workflow", async () => {
  // A run cancelled after task "a" completed: continueRun should NOT re-run "a", only "b".
  let bAttempts = 0;
  let firstRunning!: () => void;
  const firstRunningP = new Promise<void>((res) => (firstRunning = res));
  const executor: AgentExecutor = {
    async execute({ task, signal }) {
      ran.push(task.id);
      if (task.id !== "b") return { summary: `${task.id} done`, artifactPaths: [] };
      // "b" hangs on its FIRST attempt (until the run is cancelled/aborted); a later retry
      // after continueRun runs to completion normally.
      if (++bAttempts === 1) {
        firstRunning();
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      }
      return { summary: "b done", artifactPaths: [] };
    },
  };
  const rt = await OrchestrationRuntime.create({ root, executor });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  void rt.start(run.id).catch(() => {}); // drives a→(b hangs); start rejects when b aborts
  await firstRunningP;
  await rt.cancel(run.id);
  expect(rt.getRun(run.id).status).toBe("cancelled");
  expect(ran).toEqual(["a", "b"]); // b was attempted then aborted

  // Continue: "a" is preserved (never re-run), only "b" (+ memory reduce) runs to finish.
  ran.length = 0;
  const finished = await rt.continueRun(run.id);
  expect(finished.status).toBe("completed");
  expect(ran).toEqual(["b", "__team_memory_reduce"]);
  const tasks = new Map(finished.workflow.tasks.map((t) => [t.id, t.status]));
  expect(tasks.get("a")).toBe("completed");
  expect(tasks.get("b")).toBe("completed");
});

test("workspaceInfo reports the exact team workspace path, managed, and existence", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  const info = rt.workspaceInfo(run.id);
  expect(info.workspaceDir).toBe(join(root, "teams", "cosmos", "workspace"));
  expect(info.managed).toBe(true);
  expect(info.exists).toBe(false); // nothing written yet

  mkdirSync(info.workspaceDir, { recursive: true });
  expect(rt.workspaceInfo(run.id).exists).toBe(true);
});

test("workspaceInfo flags a custom external folder as unmanaged (not purgeable)", async () => {
  const external = mkdtempSync(join(tmpdir(), "mycosmos-ext-"));
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun({ ...input, workspaceDir: external });
  const info = rt.workspaceInfo(run.id);
  expect(info.workspaceDir).toBe(external);
  expect(info.managed).toBe(false);
  rmSync(external, { recursive: true, force: true });
});

test("deleteRun with purge removes the record and rm -rf's the team workspace", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun(input);
  // Seed the default team workspace with a file, as an agent would have.
  const workspace = join(root, "teams", "cosmos", "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "artifact.md"), "big output", "utf-8");
  const recordPath = join(root, "teams", "cosmos", "runs", `${run.id}.json`);
  expect(existsSync(recordPath)).toBe(true);

  const result = await rt.deleteRun(run.id, true);

  expect(result.workspacePurged).toBe(true);
  expect(existsSync(workspace)).toBe(false); // disk freed
  expect(existsSync(recordPath)).toBe(false); // record gone
  expect(() => rt.getRun(run.id)).toThrow("unknown team run");
});

test("deleteRun refuses to purge a workspace outside the managed root (a user's own folder)", async () => {
  const external = mkdtempSync(join(tmpdir(), "mycosmos-external-"));
  writeFileSync(join(external, "important.txt"), "do not delete", "utf-8");
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const run = await rt.createRun({ ...input, workspaceDir: external });

  const result = await rt.deleteRun(run.id, true);

  expect(result.workspacePurged).toBe(false); // guarded — external path untouched
  expect(existsSync(external)).toBe(true);
  expect(existsSync(join(external, "important.txt"))).toBe(true);
  rmSync(external, { recursive: true, force: true });
});

test("structure-first: pattern is captured and a broken plan is revised once", async () => {
  const brokenPlan = {
    objective: "x",
    pattern: "chain",
    rationale: "a fixed two-step pipeline",
    leadAgentId: "w@cosmos",
    members: [{ agentId: "w@cosmos", role: "worker" }],
    workflow: {
      version: 1,
      tasks: [
        { id: "a", title: "step a", instructions: "do a", assigneeAgentId: "w@cosmos", dependsOn: [], decision: "fa" },
        { id: "b", title: "step b", instructions: "do b", assigneeAgentId: "w@cosmos", dependsOn: ["missing"], decision: "fa" },
      ],
    },
  };
  const fixedPlan = structuredClone(brokenPlan);
  fixedPlan.workflow.tasks[1].dependsOn = ["a"];

  const llm = {
    async complete({ system, prompt }: { system: string; prompt: string }) {
      if (system.includes("Plan Reviewer")) return JSON.stringify({ ok: false, issues: "b depends on a missing task" });
      return JSON.stringify(prompt.includes("had these problems") ? fixedPlan : brokenPlan);
    },
  };
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm });
  const run = await rt.proposeRun({ objective: "x", agents: [{ id: "w@cosmos", name: "w" }] });
  expect(run.pattern).toBe("chain");
  expect(run.rationale).toContain("pipeline");
  // the broken dependsOn was fixed by the single revise pass
  expect(run.workflow.tasks.find((t) => t.id === "b")?.dependsOn).toEqual(["a"]);
});

test("bootstrapChat: a single @mention starts a solo run immediately", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const { run, messages } = await rt.bootstrapChat({
    body: "@lead 去调研一下市场",
    mentions: [{ name: "lead", agentId: "lead@cosmos" }],
  });

  expect(run.status).toBe("completed"); // ran to completion with the fake executor
  expect(run.team.members.map((m) => m.agentId)).toEqual(["lead@cosmos"]);
  // Exactly one real task (its title is the stripped instruction), assigned to the mentioned agent.
  const realTasks = run.workflow.tasks.filter((t) => t.assigneeAgentId === "lead@cosmos");
  expect(realTasks).toHaveLength(1);
  expect(realTasks[0].instructions).toBe("去调研一下市场");
  expect(messages[0]).toMatchObject({ kind: "user" });
  expect(ran).toContain(realTasks[0].id);
});

test("bootstrapChat: connected agents share ONE task, unconnected get their own", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  const { run } = await rt.bootstrapChat({
    body: "@lead @worker @helper 一起把它做完",
    mentions: [
      { name: "lead", agentId: "lead@cosmos" },
      { name: "worker", agentId: "worker@cosmos" },
      { name: "helper", agentId: "helper@cosmos" },
    ],
    links: [["lead@cosmos", "worker@cosmos"]], // lead+worker connected; helper alone
  });

  expect(run.team.members).toHaveLength(3);
  // 2 groups → 2 tasks: {lead,worker} share one (assigned to lead), helper gets his own.
  const taskAssignees = run.workflow.tasks
    .filter((t) => !t.id.startsWith("__"))
    .map((t) => t.assigneeAgentId)
    .sort();
  expect(taskAssignees).toEqual(["helper@cosmos", "lead@cosmos"]);
});

test("bootstrapChat: rejects when no valid @mention", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor });
  await expect(rt.bootstrapChat({ body: "hello", mentions: [] })).rejects.toThrow();
});

// ── Team Group Chat (run-less send path, Doc §E) ──────────────────────────────
const fakeLLM = { complete: async () => "收到，我看看。" };
const chatTeam = {
  id: "team-alpha",
  name: "Alpha",
  leaderId: "lead@cosmos",
  members: [
    { agentId: "lead@cosmos", name: "lead" },
    { agentId: "worker@cosmos", name: "worker" },
  ],
};
const inboxOf = (name: string) => join(root, "teams", chatTeam.id, "inboxes", `${name}.json`);

test("sendTeamChat: no @ defaults to the Leader and the idle Leader replies", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const { messages: msgs } = await rt.sendTeamChat({ team: chatTeam, body: "帮我看看这个需求" });

  expect(msgs[0]).toMatchObject({ author: "you", kind: "user", teamId: "team-alpha" });
  expect(msgs.some((m) => m.author === "lead" && m.kind === "agent")).toBe(true);
  // Delivered to the leader's mailbox, not the worker's.
  expect(existsSync(inboxOf("lead"))).toBe(true);
  expect(existsSync(inboxOf("worker"))).toBe(false);
  // The whole exchange is readable from the team transcript.
  expect(rt.getTeamChat("team-alpha").length).toBe(msgs.length);
});

test("sendTeamChat: @worker routes only to that member", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  await rt.sendTeamChat({
    team: chatTeam,
    body: "@worker 去查一下 X",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  expect(existsSync(inboxOf("worker"))).toBe(true);
  expect(existsSync(inboxOf("lead"))).toBe(false);
});

test("sendTeamChat: @all broadcasts to every member except the sender", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const { messages: msgs } = await rt.sendTeamChat({ team: chatTeam, body: "@all 同步一下进度" });
  expect(existsSync(inboxOf("lead"))).toBe(true);
  expect(existsSync(inboxOf("worker"))).toBe(true);
  // Both idle members reply.
  const replies = msgs.filter((m) => m.kind === "agent");
  expect(replies.map((m) => m.author).sort()).toEqual(["lead", "worker"]);
});

test("sendTeamChat: works with no run in existence (root-fix for 发不出去)", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  expect(rt.snapshot()).toHaveLength(0); // no runs at all
  const { messages: msgs } = await rt.sendTeamChat({ team: chatTeam, body: "在吗" });
  expect(msgs.length).toBeGreaterThanOrEqual(1);
});

test("distillExperiences: each worker's EXPERIENCE.md gets a headered entry on completion", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: { complete: async () => "- 教训：先跑验证再动手，返工更少" } });
  const run = await rt.createRun(input); // team "Cosmos", lead + worker each own a completed task
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  const finished = await rt.start(run.id);
  expect(finished.status).toBe("completed");

  const expPath = (id: string) => join(root, "agents", id.replace(/[^A-Za-z0-9_-]/g, "_"), "EXPERIENCE.md");
  for (const [id, role] of [["lead@cosmos", "lead"], ["worker@cosmos", "worker"]] as const) {
    expect(existsSync(expPath(id))).toBe(true);
    const doc = readFileSync(expPath(id), "utf-8");
    // Header format: {ProjectName} - {TeamName} - {RoleName} - {Time}
    expect(doc).toMatch(new RegExp(`## workspace - Cosmos - ${role} - `));
    expect(doc).toContain("先跑验证再动手");
  }
});

test("classifyChatIntent: previews workLike with zero side effects (no run created, nothing sent)", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });

  const task = rt.classifyChatIntent({
    body: "@worker 写一份市场报告",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  expect(task.workLike).toBe(true);
  expect(task.instruction).toBe("写一份市场报告");

  const chat = rt.classifyChatIntent({
    body: "@worker 你觉得你的评价合理吗",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  expect(chat.workLike).toBe(false);

  expect(rt.snapshot()).toHaveLength(0); // preview only — nothing was actually dispatched
});

test("sendTeamChat: forceChat overrides a workLike classification into a chat reply", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const { messages } = await rt.sendTeamChat({
    team: chatTeam,
    body: "@worker 写一份市场报告",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
    forceChat: true,
  });

  expect(rt.snapshot().filter((r) => r.team.id === chatTeam.id)).toHaveLength(0); // no task dispatched
  expect(messages.some((m) => m.author === "worker" && m.kind === "agent")).toBe(true); // chatted instead
});

test("sendTeamChat: an actionable @request dispatches a real task (not just a reply)", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  await rt.sendTeamChat({
    team: chatTeam,
    body: "@worker 写一份市场报告",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  await new Promise((r) => setTimeout(r, 40)); // let the fire-and-forget start settle
  const runs = rt.snapshot().filter((r) => r.team.id === chatTeam.id);
  expect(runs.length).toBe(1);
  const task = runs[0].workflow.tasks.find((t) => t.assigneeAgentId === "worker@cosmos");
  expect(task?.instructions).toContain("写一份市场报告");
});

test("sendTeamChat: a status question stays chat — no run is created", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  await rt.sendTeamChat({
    team: chatTeam,
    body: "@worker 进度如何？",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  expect(rt.snapshot()).toHaveLength(0);
});

test("sendTeamChat: '@A 写诗 然后发给 @B 评价' builds an A→B collaboration chain", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  await rt.sendTeamChat({
    team: chatTeam, // lead + worker
    body: "@lead 帮我写首诗 然后发给@worker 评价",
    mentions: [
      { name: "lead", agentId: "lead@cosmos" },
      { name: "worker", agentId: "worker@cosmos" },
    ],
  });
  await new Promise((r) => setTimeout(r, 60)); // let the fire-and-forget run advance

  const run = rt.snapshot().find((r) => r.team.id === chatTeam.id)!;
  const real = run.workflow.tasks.filter((t) => !t.id.startsWith("__"));
  expect(real).toHaveLength(2);
  const leadTask = real.find((t) => t.assigneeAgentId === "lead@cosmos")!;
  const workerTask = real.find((t) => t.assigneeAgentId === "worker@cosmos")!;
  expect(leadTask.instructions).toBe("帮我写首诗");
  expect(workerTask.instructions).toBe("评价");
  // The collaboration edge: worker's task depends on lead's.
  expect(workerTask.dependsOn).toContain(leadTask.id);
});

test("sendTeamChat: '@X 你好' is a greeting → chat, never a task/run", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const { messages } = await rt.sendTeamChat({
    team: chatTeam,
    body: "@worker 你好",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  expect(rt.snapshot()).toHaveLength(0); // no run created
  expect(messages.some((m) => m.author === "worker" && m.kind === "agent")).toBe(true); // it replied
});

// ── sendChat (run-scoped path) should apply the same chatty/task classification ──────────
test("sendChat: an idle member asked a 吗-question (no ？) gets a quick reply, not a new task", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  const finished = await rt.start(run.id); // lead + worker tasks both complete; worker now idle

  const messages = await rt.sendChat(finished.id, {
    body: "@worker 你觉得你的评价合理吗",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });

  expect(messages.some((m) => m.author === "worker" && m.kind === "agent")).toBe(true);
  const real = rt.getRun(finished.id).workflow.tasks.filter((t) => !t.id.startsWith("__"));
  expect(real).toHaveLength(2); // no task injected — still just the original a/b
});

test("sendChat: a leading-为什么 question (no trailing ？/吗) also stays chat, not a task", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  const finished = await rt.start(run.id);

  const messages = await rt.sendChat(finished.id, {
    body: "@worker 为什么不能直接告诉我结果",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });

  expect(messages.some((m) => m.author === "worker" && m.kind === "agent")).toBe(true);
  const real = rt.getRun(finished.id).workflow.tasks.filter((t) => !t.id.startsWith("__"));
  expect(real).toHaveLength(2);
});

test("sendChat: a real instruction to an idle member still dispatches a task", async () => {
  const rt = await OrchestrationRuntime.create({ root, executor: fakeExecutor, llm: fakeLLM });
  const run = await rt.createRun(input);
  await rt.plan(run.id);
  await rt.requestApproval(run.id);
  const finished = await rt.start(run.id);

  await rt.sendChat(finished.id, {
    body: "@worker 再写一份竞品分析",
    mentions: [{ name: "worker", agentId: "worker@cosmos" }],
  });
  await new Promise((r) => setTimeout(r, 60)); // let the reopened run's fire-and-forget settle

  const real = rt.getRun(finished.id).workflow.tasks.filter((t) => !t.id.startsWith("__"));
  expect(real).toHaveLength(3);
  expect(real.some((t) => t.instructions.includes("竞品分析"))).toBe(true);
});
