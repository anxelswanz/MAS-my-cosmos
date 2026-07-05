import { randomUUID } from "node:crypto";
import type {
  AgentExecutionErrorKind,
  CreateTeamRunInput,
  TeamRun,
  TeamRunStatus,
  WorkflowTask,
} from "./orchestration-types.ts";
import { readyTasks, validateWorkflow } from "./workflow.ts";

export type { TeamRunStatus } from "./orchestration-types.ts";

const TRANSITIONS: Record<TeamRunStatus, readonly TeamRunStatus[]> = {
  draft: ["planning", "cancelled"],
  planning: ["awaiting_approval", "failed", "cancelled"],
  awaiting_approval: ["planning", "running", "cancelled"],
  running: ["paused", "completed", "failed", "cancelled"],
  paused: ["planning", "running", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export class Orchestrator {
  private readonly runs = new Map<string, TeamRun>();
  private activeRunId: string | null = null;

  constructor(initialRuns: TeamRun[] = []) {
    for (const run of initialRuns) {
      this.runs.set(run.id, structuredClone(run));
      if (run.holdsExecutionSlot) {
        if (this.activeRunId) throw new Error("multiple team runs hold the active execution slot");
        this.activeRunId = run.id;
      }
    }
  }

  createRun(input: string | CreateTeamRunInput): TeamRun {
    const now = Date.now();
    const run: TeamRun = {
      id: randomUUID(),
      ...(typeof input === "string" ? emptyRunInput(input) : structuredClone(input)),
      status: "draft",
      holdsExecutionSlot: false,
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(run.id, run);
    return structuredClone(run);
  }

  getRun(runId: string): TeamRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`unknown team run: ${runId}`);
    return structuredClone(run);
  }

  /** Forget a run entirely (used when the user permanently deletes it). Refuses while it holds
   *  the active execution slot — stop it first — so we never yank a run out from under the loop.
   *  Returns the removed run (for the caller to clean up its workspace / files). */
  removeRun(runId: string): TeamRun {
    const run = this.requireRun(runId);
    if (this.activeRunId === runId) {
      throw new Error("cannot delete a running run — pause or cancel it first");
    }
    this.runs.delete(runId);
    return structuredClone(run);
  }

  snapshot(): TeamRun[] {
    return [...this.runs.values()].map((run) => structuredClone(run));
  }

  /** Replace a scrum run's live state (backlog / sprints / current pointer). The Scrum loop
   *  drives everything through this + the checkpoint store, the way the DAG path uses the
   *  per-task mutators. */
  patchScrum(runId: string, scrum: TeamRun["scrum"]): TeamRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`unknown team run: ${runId}`);
    run.scrum = structuredClone(scrum);
    run.updatedAt = Date.now();
    return structuredClone(run);
  }

  transition(runId: string, nextStatus: TeamRunStatus): TeamRun {
    const current = this.runs.get(runId);
    if (!current) throw new Error(`unknown team run: ${runId}`);
    if (!TRANSITIONS[current.status].includes(nextStatus)) {
      throw new Error(`invalid team run transition: ${current.status} -> ${nextStatus}`);
    }
    if (nextStatus === "awaiting_approval" || nextStatus === "running") {
      const issues = validateWorkflow(current);
      if (issues.length > 0) throw new Error(issues.join("; "));
    }
    if (nextStatus === "running") this.assertExecutionSlotAvailable(current);

    const next: TeamRun = {
      ...current,
      status: nextStatus,
      holdsExecutionSlot:
        nextStatus === "running" || (current.holdsExecutionSlot && !isTerminal(nextStatus)),
      updatedAt: Date.now(),
    };
    if (nextStatus === "running") this.activeRunId = runId;
    if (isTerminal(nextStatus)) this.activeRunId = null;
    this.runs.set(runId, next);
    return structuredClone(next);
  }

  /** Confirm a proposed candidate → real member; rewrite tasks that referenced it. */
  confirmProposedMember(runId: string, tentativeId: string, resolvedAgentId: string, role: string): TeamRun {
    const run = this.requireRun(runId);
    if (run.status === "running") throw new Error("cannot change members while running");
    const proposed = (run.proposedMembers ?? []).find((p) => p.tentativeId === tentativeId);
    if (!proposed) throw new Error(`unknown proposed member: ${tentativeId}`);
    run.team.members.push({ agentId: resolvedAgentId, role });
    run.proposedMembers = (run.proposedMembers ?? []).filter((p) => p.tentativeId !== tentativeId);
    for (const t of run.workflow.tasks) if (t.assigneeAgentId === tentativeId) t.assigneeAgentId = resolvedAgentId;
    run.updatedAt = Date.now();
    this.runs.set(runId, run);
    return structuredClone(run);
  }

  /** Reject a proposed candidate → drop it and any tasks assigned to it. */
  rejectProposedMember(runId: string, tentativeId: string): TeamRun {
    const run = this.requireRun(runId);
    if (run.status === "running") throw new Error("cannot change members while running");
    const droppedTasks = new Set(
      run.workflow.tasks.filter((t) => t.assigneeAgentId === tentativeId).map((t) => t.id),
    );
    run.proposedMembers = (run.proposedMembers ?? []).filter((p) => p.tentativeId !== tentativeId);
    run.workflow.tasks = run.workflow.tasks
      .filter((t) => t.assigneeAgentId !== tentativeId)
      .map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => !droppedTasks.has(d)) }));
    run.updatedAt = Date.now();
    this.runs.set(runId, run);
    return structuredClone(run);
  }

  /** Append a member to a live run's roster (chat-room "拉他一起干活"). Unlike
   *  confirmProposedMember this is allowed WHILE RUNNING — it never touches in-flight tasks,
   *  it only grows the roster so a following injectTask can assign work to the newcomer.
   *  No-op (returns the run) if the agent is already a member. */
  addMember(runId: string, agentId: string, role: string): TeamRun {
    const run = this.requireRun(runId);
    if (!run.team.members.some((m) => m.agentId === agentId)) {
      run.team.members.push({ agentId, role });
      run.updatedAt = Date.now();
      this.runs.set(runId, run);
    }
    return structuredClone(run);
  }

  /** Append a single task to a live run's workflow (chat-room dispatch / handoff). Unlike
   *  updateWorkflow this is allowed WHILE RUNNING: the user drives new work into an in-flight
   *  team from the chat room, and the scheduler picks the task up on its next ready-pass (the
   *  runtime wakes the loop after calling this). The task's assignee must already be a member
   *  and every dependency must exist, so the DAG stays valid; bumps the workflow version. */
  injectTask(runId: string, task: WorkflowTask): TeamRun {
    const run = this.requireRun(runId);
    if (run.workflow.tasks.some((t) => t.id === task.id)) {
      throw new Error(`task ${task.id} already exists`);
    }
    if (!run.team.members.some((m) => m.agentId === task.assigneeAgentId)) {
      throw new Error(`task assigned to non-member ${task.assigneeAgentId}`);
    }
    for (const dep of task.dependsOn) {
      if (!run.workflow.tasks.some((t) => t.id === dep)) {
        throw new Error(`task ${task.id} depends on missing task ${dep}`);
      }
    }
    run.workflow = {
      ...run.workflow,
      version: run.workflow.version + 1,
      tasks: [...run.workflow.tasks, structuredClone(task)],
    };
    run.updatedAt = Date.now();
    this.runs.set(runId, run);
    return structuredClone(run);
  }

  /** Replace the workflow's tasks (edit DAG) — forbidden while running; bumps version. */
  updateWorkflow(runId: string, tasks: WorkflowTask[]): TeamRun {
    const run = this.requireRun(runId);
    if (run.status === "running") throw new Error("cannot edit workflow while the team is running");
    run.workflow = {
      ...run.workflow,
      version: run.workflow.version + 1,
      tasks: structuredClone(tasks),
    };
    run.updatedAt = Date.now();
    this.runs.set(runId, run);
    return structuredClone(run);
  }

  getReadyTasks(runId: string): WorkflowTask[] {
    return structuredClone(readyTasks(this.requireRun(runId).workflow.tasks));
  }

  startTask(runId: string, taskId: string): WorkflowTask {
    const run = this.requireRun(runId);
    if (run.status !== "running") {
      throw new Error("team run must be running to start tasks");
    }
    if (!readyTasks(run.workflow.tasks).some((task) => task.id === taskId)) {
      throw new Error(`task ${taskId} is not ready`);
    }
    return this.setTaskStatus(run, taskId, "running");
  }

  completeTask(runId: string, taskId: string): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    if (task.status !== "running") throw new Error(`task ${taskId} is not running`);
    return this.setTaskStatus(run, taskId, "completed");
  }

  recordTaskAttempt(runId: string, taskId: string): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    if (task.status !== "running") throw new Error(`task ${taskId} is not running`);
    task.attempts = (task.attempts ?? 0) + 1;
    task.lastError = undefined;
    run.updatedAt = Date.now();
    return structuredClone(task);
  }

  recordTaskResult(
    runId: string,
    taskId: string,
    result: { summary: string; artifactPaths: string[] },
  ): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    task.result = { ...structuredClone(result), completedAt: Date.now() };
    return this.completeTask(runId, taskId);
  }

  failTask(runId: string, taskId: string): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    if (task.status !== "running") throw new Error(`task ${taskId} is not running`);
    return this.setTaskStatus(run, taskId, "failed");
  }

  recordTaskFailure(
    runId: string,
    taskId: string,
    error: { kind: AgentExecutionErrorKind; message: string },
  ): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    task.lastError = { ...error, occurredAt: Date.now() };
    return this.failTask(runId, taskId);
  }

  /** Revert a task to `pending` (used when a run is paused/cancelled mid-flight): it becomes
   *  ready again so a later resume re-runs it from the top, instead of being stuck "running"
   *  or wrongly marked "failed". Attempts are reset so the resumed run gets a fresh budget. */
  resetTask(runId: string, taskId: string): WorkflowTask {
    const run = this.requireRun(runId);
    const task = this.requireTask(run, taskId);
    task.attempts = 0;
    task.lastError = undefined;
    return this.setTaskStatus(run, taskId, "pending");
  }

  /** Re-open a TERMINAL run (completed/failed/cancelled) so its team can pick the work back up
   *  where it stopped. Bypasses the normal state machine on purpose (like patchScrum): terminal
   *  states have no outgoing transitions, but "continue the same team on the same workflow" is a
   *  deliberate user action. Completed tasks are preserved; anything not completed is reset to
   *  `pending` (fresh attempt budget) so a following start() re-runs exactly the remaining work.
   *  The run lands in `paused` — the caller then start()s it to resume. No-op for non-terminal
   *  runs (a paused/awaiting run resumes via start() directly). */
  reopen(runId: string): TeamRun {
    const run = this.requireRun(runId);
    if (!isTerminal(run.status)) return structuredClone(run);
    run.status = "paused";
    run.holdsExecutionSlot = false;
    for (const task of run.workflow.tasks) {
      if (task.status !== "completed") {
        task.status = "pending";
        task.attempts = 0;
        task.lastError = undefined;
      }
    }
    run.updatedAt = Date.now();
    this.runs.set(runId, run);
    return structuredClone(run);
  }

  isWorkflowComplete(runId: string): boolean {
    const tasks = this.requireRun(runId).workflow.tasks;
    return tasks.length > 0 && tasks.every((task) => task.status === "completed");
  }

  private assertExecutionSlotAvailable(candidate: TeamRun): void {
    const active =
      this.activeRunId && this.activeRunId !== candidate.id
        ? this.runs.get(this.activeRunId)
        : undefined;
    if (active) {
      throw new Error(`team ${active.team.id} already holds the active execution slot`);
    }
  }

  private requireRun(runId: string): TeamRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`unknown team run: ${runId}`);
    return run;
  }

  private requireTask(run: TeamRun, taskId: string): WorkflowTask {
    const task = run.workflow.tasks.find((candidate) => candidate.id === taskId);
    if (!task) throw new Error(`unknown workflow task: ${taskId}`);
    return task;
  }

  private setTaskStatus(
    run: TeamRun,
    taskId: string,
    status: WorkflowTask["status"],
  ): WorkflowTask {
    const task = this.requireTask(run, taskId);
    task.status = status;
    run.updatedAt = Date.now();
    return structuredClone(task);
  }
}

function isTerminal(status: TeamRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function emptyRunInput(teamId: string): CreateTeamRunInput {
  return {
    team: { id: teamId, name: teamId, leadAgentId: "", members: [] },
    objective: "",
    workflow: { id: randomUUID(), version: 1, tasks: [] },
  };
}
