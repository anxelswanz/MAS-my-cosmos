// Scrum execution loop (doc: scrum-mode). Drives one Scrum run through its sprints. Unlike
// the waterfall DAG runner, this is an iterative loop per sprint:
//   1. Contract negotiation — Generator proposes a Definition of Done + an EXECUTABLE
//      acceptance command; the Evaluator (who OWNS acceptance) reviews until both agree, or
//      the sprint is kicked back to the Planner to re-plan.
//   2. Build — the Generator (a real astraea process) does the work in the shared workspace.
//   3. Evaluate — the orchestrator RUNS the agreed command; exit code is the objective
//      verdict (not a vibe). On fail, the Evaluator writes feedback and the Generator iterates.
// The "meetings" (plan/negotiate/feedback) are LLM calls; the "hands" (build) is astraea; the
// verdict is a real command. Everything here is injectable so the loop is unit-testable.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { extractJson, type LLMClient } from "./planner.ts";
import { parsePlan } from "./scrum-planner.ts";
import type { AgentExecutor } from "./task-runner.ts";
import type {
  ScrumState,
  Sprint,
  SprintContract,
  TeamRun,
  WorkflowTask,
} from "./orchestration-types.ts";
import type { CommandRunner } from "./command-runner.ts";

const PLAN_FILE = "plan.json";
const PLAN_POLL_MS = 1500;

export const MAX_CONTRACT_ROUNDS = 3; // G↔E negotiation before a re-plan
export const MAX_BUILD_ROUNDS = 5; // build↔eval iterations before a sprint is blocked
export const MAX_REPLANS = 2; // whole-plan kickbacks to the Planner before giving up

export interface ScrumEmit {
  (type: string, summary: string, extra?: { actor?: string; target?: string; kind?: string }): void;
}

export interface ScrumDeps {
  runId: string;
  llm: LLMClient;
  executor: AgentExecutor;
  commands: CommandRunner;
  workspaceDir: string;
  getRun(): TeamRun;
  patchScrum(scrum: ScrumState): Promise<void>; // persist live state (+ checkpoint)
  emit: ScrumEmit;
  isRunning(): boolean; // false when paused/cancelled → stop cleanly
  signal: AbortSignal;
  onComplete(): Promise<void>; // transition the run to completed
  onBlocked(reason: string): Promise<void>; // pause the run for the user
}

const roleId = (run: TeamRun, role: string) => run.team.members.find((m) => m.role === role)?.agentId ?? "";
const shortName = (id: string) => `@${id.split("@")[0]}`;

async function askJson<T>(llm: LLMClient, system: string, prompt: string): Promise<T> {
  return extractJson(await llm.complete({ system, prompt })) as T;
}

// ---- LLM "meetings" ---------------------------------------------------------------------

const GEN_SYSTEM =
  "You are the Generator in a Scrum team. Propose a sprint CONTRACT for the given sprint. " +
  "Define what DONE looks like BEFORE writing code, and an EXECUTABLE acceptance command that " +
  "returns a verdict (exit 0 = pass) — a real command (tests/build/lint/script), never a vibe. " +
  'Respond with ONLY JSON: {"definitionOfDone":string,"acceptanceCriteria":string,"verifyCommand":string}';

const EVAL_SYSTEM =
  "You are the Evaluator in a Scrum team and you OWN acceptance. Review the Generator's proposed " +
  "contract against the sprint deliverables. The acceptance criteria must be executable and testable " +
  "(a command that returns a verdict). If the contract is sensible, agree. If it is not implementable " +
  "or testable, do NOT force it — object so the team re-plans. You may tighten the command/criteria. " +
  'Respond with ONLY JSON: {"agreed":boolean,"acceptanceCriteria":string,"verifyCommand":string,"objection":string}';

const FEEDBACK_SYSTEM =
  "You are the Evaluator. The acceptance command FAILED. From the command output, write concise, " +
  "actionable feedback telling the Generator what to fix to pass. " +
  'Respond with ONLY JSON: {"feedback":string}';

const REPLAN_SYSTEM =
  "You are the Planner. The Generator and Evaluator could not agree on a testable contract for this " +
  "sprint — the deliverables are likely unclear or not verifiable. Rewrite this sprint's goal and " +
  "deliverables to be smaller and executable-verifiable. " +
  'Respond with ONLY JSON: {"goal":string,"deliverables":[string]}';

function sprintBrief(run: TeamRun, sprint: Sprint): string {
  return [
    `Objective: ${run.objective}`,
    `Sprint ${sprint.index}: ${sprint.name}`,
    `Goal: ${sprint.goal}`,
    `Deliverables: ${sprint.deliverables.join("; ")}`,
    `Workspace: ${"the shared project workspace"}`,
  ].join("\n");
}

// ---- The loop ---------------------------------------------------------------------------

export async function runScrumLoop(deps: ScrumDeps): Promise<void> {
  // Phase 0 — the Planner AGENT builds the Product Backlog + Sprints LIVE (writes plan.json,
  // which the orchestrator polls). Only runs when the backlog hasn't been produced yet.
  {
    const run = deps.getRun();
    if (run.scrum && run.scrum.sprints.length === 0) {
      const planned = await planWithPlanner(deps, run);
      if (!deps.isRunning()) return;
      if (!planned) {
        await deps.onBlocked("Planner 没有产出可用的 Product Backlog / Sprints");
        return;
      }
    }
  }

  for (;;) {
    if (!deps.isRunning()) return;
    const run = deps.getRun();
    const scrum = run.scrum;
    if (!scrum) throw new Error("scrum run has no scrum state");

    const sprint = nextSprint(scrum);
    if (!sprint) {
      await deps.onComplete();
      return;
    }
    scrum.currentSprintId = sprint.id;

    // 1) Negotiate the sprint contract.
    const contract = await negotiate(deps, run, sprint, scrum);
    if (!deps.isRunning()) return;
    if (!contract) {
      // Couldn't agree → re-plan, or block if we've re-planned too many times.
      if (scrum.replans >= MAX_REPLANS) {
        sprint.status = "blocked";
        await deps.patchScrum(scrum);
        await deps.onBlocked(`sprint "${sprint.name}" 无法达成可测合同，已达 re-plan 上限`);
        return;
      }
      scrum.replans += 1;
      sprint.status = "replanning";
      await deps.patchScrum(scrum);
      deps.emit("scrum_replan", `${sprint.name}：合同谈不拢，打回 Planner 重规划（第 ${scrum.replans} 次）`, { kind: "lifecycle" });
      await replanSprint(deps, run, sprint);
      sprint.status = "pending";
      sprint.contract = undefined;
      await deps.patchScrum(scrum);
      continue; // retry this sprint with the revised deliverables
    }
    sprint.contract = contract;
    sprint.status = "building";
    await deps.patchScrum(scrum);

    // 2/3) Build ↔ Evaluate until the command passes or the budget is exhausted.
    const ok = await buildAndEvaluate(deps, run, sprint, scrum, contract);
    if (!deps.isRunning()) return;
    if (!ok) {
      sprint.status = "blocked";
      await deps.patchScrum(scrum);
      await deps.onBlocked(`sprint "${sprint.name}" 反复未通过验收（已达 ${MAX_BUILD_ROUNDS} 轮）`);
      return;
    }

    // Sprint done — mark its backlog items delivered.
    sprint.status = "done";
    for (const it of scrum.backlog) if (it.sprintId === sprint.id) it.status = "done";
    await deps.patchScrum(scrum);
    deps.emit("scrum_sprint_done", `✅ ${sprint.name} 通过验收`, { kind: "lifecycle" });
  }
}

function nextSprint(scrum: ScrumState): Sprint | undefined {
  return scrum.sprints.find((s) => s.status !== "done" && s.status !== "blocked");
}

const generatorIds = (run: TeamRun) => run.team.members.filter((m) => m.role === "generator").map((m) => m.agentId);

// Phase 0: run the Planner agent to produce plan.json, polling it so the backlog + sprints
// grow live in the UI. Returns true once at least one sprint has been parsed.
async function planWithPlanner(deps: ScrumDeps, run: TeamRun): Promise<boolean> {
  const planner = roleId(run, "planner");
  const gens = generatorIds(run);
  deps.emit("scrum_planning", `${shortName(planner)} 开始拆解 Product Backlog 与 Sprints`, { actor: planner, kind: "started" });

  const planPath = join(deps.workspaceDir, PLAN_FILE);
  const task: WorkflowTask = {
    id: "planning",
    title: "拆解 Product Backlog 与 Sprints",
    instructions: [
      `Objective: ${run.objective}`,
      "As the Planner, break the objective into a prioritised Product Backlog and a set of Sprints.",
      `Generators available for sprints (by name): ${gens.map((g) => g.split("@")[0]).join(", ")}.`,
      `Write the plan with cosmos ws_write to a file named "${PLAN_FILE}" in the shared workspace, in EXACTLY this JSON schema (you may overwrite it as you refine):`,
      '{"backlog":[{"title":string,"priority":number}],"sprints":[{"name":string,"goal":string,"deliverables":[string],"backlogTitles":[string],"generator":string}]}',
      "Rules: priority 1 = highest. 1-4 sprints in delivery order. Each sprint's backlogTitles are a subset of backlog titles (verbatim). deliverables must be things an executable command can later verify. Assign each sprint a generator (one of the names above).",
    ].join("\n"),
    assigneeAgentId: planner,
    dependsOn: [],
    decision: "fa",
    status: "pending",
  };

  const exec = deps.executor.execute({ run: deps.getRun(), task, attempt: 1, signal: deps.signal }).then(
    () => ({ ok: true as const }),
    (e: unknown) => ({ ok: false as const, error: e }),
  );

  // Poll plan.json while the Planner works so the board fills in live.
  let running = true;
  void exec.then(() => (running = false));
  let lastSprintCount = -1;
  const tryRead = async () => {
    let raw: string;
    try {
      raw = await readFile(planPath, "utf-8");
    } catch {
      return;
    }
    const parsed = parsePlan(raw, gens);
    if (!parsed) return;
    // Only re-persist when something changed (avoid churn); keep already-run sprint statuses.
    if (parsed.sprints.length !== lastSprintCount || parsed.backlog.length) {
      lastSprintCount = parsed.sprints.length;
      const scrum = deps.getRun().scrum!;
      scrum.backlog = parsed.backlog;
      scrum.sprints = parsed.sprints;
      scrum.currentSprintId = parsed.sprints[0]?.id;
      await deps.patchScrum(scrum);
    }
  };

  while (running && deps.isRunning()) {
    await new Promise((r) => setTimeout(r, PLAN_POLL_MS));
    await tryRead();
  }
  await exec;
  await tryRead(); // final read after the Planner finishes

  const scrum = deps.getRun().scrum!;
  if (scrum.sprints.length > 0) {
    deps.emit("scrum_planning", `Backlog 就绪：${scrum.backlog.length} 条 · ${scrum.sprints.length} 个 sprint`, { actor: planner, kind: "done" });
    return true;
  }
  return false;
}

async function negotiate(deps: ScrumDeps, run: TeamRun, sprint: Sprint, scrum: ScrumState): Promise<SprintContract | null> {
  const gen = sprint.assigneeGeneratorId ?? roleId(run, "generator");
  const evl = roleId(run, "evaluator");
  sprint.status = "negotiating";
  await deps.patchScrum(scrum);
  let objection = "";
  for (let round = 1; round <= MAX_CONTRACT_ROUNDS; round++) {
    if (!deps.isRunning()) return null;
    const proposal = await askJson<{ definitionOfDone: string; acceptanceCriteria: string; verifyCommand: string }>(
      deps.llm,
      GEN_SYSTEM,
      `${sprintBrief(run, sprint)}\n${objection ? `Evaluator's objection to fix: ${objection}` : ""}`,
    );
    deps.emit("scrum_contract", `${shortName(gen)} 提出 sprint 合同（第 ${round} 轮）`, { actor: gen, target: evl, kind: "message" });

    const review = await askJson<{ agreed: boolean; acceptanceCriteria?: string; verifyCommand?: string; objection?: string }>(
      deps.llm,
      EVAL_SYSTEM,
      `${sprintBrief(run, sprint)}\nProposed contract: ${JSON.stringify(proposal)}`,
    );
    if (review.agreed) {
      deps.emit("scrum_contract", `${shortName(evl)} 接受合同 ✅`, { actor: evl, target: gen, kind: "message" });
      return {
        definitionOfDone: proposal.definitionOfDone,
        acceptanceCriteria: review.acceptanceCriteria || proposal.acceptanceCriteria,
        verifyCommand: review.verifyCommand || proposal.verifyCommand,
        agreed: true,
        rounds: round,
      };
    }
    objection = review.objection || "acceptance not testable";
    deps.emit("scrum_contract", `${shortName(evl)} 异议：${objection}`, { actor: evl, target: gen, kind: "message" });
  }
  return null; // no agreement within the round budget
}

async function replanSprint(deps: ScrumDeps, run: TeamRun, sprint: Sprint): Promise<void> {
  const planner = roleId(run, "planner");
  const revised = await askJson<{ goal: string; deliverables: string[] }>(
    deps.llm,
    REPLAN_SYSTEM,
    sprintBrief(run, sprint),
  );
  if (revised.goal) sprint.goal = revised.goal;
  if (Array.isArray(revised.deliverables) && revised.deliverables.length) sprint.deliverables = revised.deliverables;
  deps.emit("scrum_replan", `${shortName(planner)} 重定义 ${sprint.name} 的交付物`, { actor: planner, kind: "lifecycle" });
}

async function buildAndEvaluate(
  deps: ScrumDeps,
  run: TeamRun,
  sprint: Sprint,
  scrum: ScrumState,
  contract: SprintContract,
): Promise<boolean> {
  const gen = sprint.assigneeGeneratorId ?? roleId(run, "generator");
  const evl = roleId(run, "evaluator");
  let feedback = "";
  for (let round = 1; round <= MAX_BUILD_ROUNDS; round++) {
    if (!deps.isRunning()) return false;
    sprint.status = "building";
    sprint.buildRounds = round;
    await deps.patchScrum(scrum);
    deps.emit("scrum_build", `${shortName(gen)} 构建 ${sprint.name}（第 ${round} 轮）`, { actor: gen, kind: "started" });

    const task: WorkflowTask = {
      id: `${sprint.id}-build-${round}`,
      title: `构建 ${sprint.name}`,
      instructions: [
        sprintBrief(run, sprint),
        `Definition of Done: ${contract.definitionOfDone}`,
        `Acceptance (your work MUST make this command pass): ${contract.verifyCommand}`,
        feedback ? `Evaluator feedback to address: ${feedback}` : "",
        "Do the work in the shared workspace.",
      ].filter(Boolean).join("\n"),
      assigneeAgentId: gen,
      dependsOn: [],
      decision: "fa",
      status: "pending",
    };
    await deps.executor.execute({ run: deps.getRun(), task, attempt: round, signal: deps.signal });
    if (!deps.isRunning()) return false;

    // Objective verdict: the orchestrator runs the agreed command.
    sprint.status = "evaluating";
    await deps.patchScrum(scrum);
    deps.emit("scrum_evaluate", `${shortName(evl)} 跑验收命令：${contract.verifyCommand}`, { actor: evl, kind: "started" });
    const verdict = await deps.commands.run(contract.verifyCommand, deps.workspaceDir);
    sprint.lastVerdict = { passed: verdict.passed, output: verdict.output, at: Date.now() };
    await deps.patchScrum(scrum);

    if (verdict.passed) {
      deps.emit("scrum_verdict", `${sprint.name} 验收通过（exit 0）`, { actor: evl, kind: "done" });
      return true;
    }
    deps.emit("scrum_verdict", `${sprint.name} 验收未过（exit ${verdict.exitCode}）`, { actor: evl, kind: "message" });
    const fb = await askJson<{ feedback: string }>(
      deps.llm,
      FEEDBACK_SYSTEM,
      `${sprintBrief(run, sprint)}\nCommand: ${contract.verifyCommand}\nOutput:\n${verdict.output}`,
    );
    feedback = fb.feedback || "make the acceptance command pass";
    sprint.feedback = feedback;
    await deps.patchScrum(scrum);
    deps.emit("scrum_feedback", `${shortName(evl)} → ${shortName(gen)}：${feedback}`, { actor: evl, target: gen, kind: "message" });
  }
  return false;
}
