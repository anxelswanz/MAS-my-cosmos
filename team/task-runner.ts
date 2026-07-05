import type {
  AgentExecutionErrorKind,
  TeamRun,
  WorkflowTask,
} from "./orchestration-types.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { SendInput } from "./store.ts";

export interface AgentExecutionContext {
  run: TeamRun;
  task: WorkflowTask;
  attempt: number;
  signal: AbortSignal;
}

export interface AgentExecutionResult {
  summary: string;
  artifactPaths: string[];
}

export interface AgentExecutor {
  execute(context: AgentExecutionContext): Promise<AgentExecutionResult>;
}

export class AgentExecutionError extends Error {
  constructor(
    readonly kind: AgentExecutionErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "AgentExecutionError";
  }
}

/** Thrown when a task is interrupted by an external abort (pause / cancel) mid-flight. The
 *  task is reverted to pending (resumable) rather than retried or failed. */
export class TaskAborted extends Error {
  constructor() {
    super("task aborted");
    this.name = "TaskAborted";
  }
}

interface TaskRunnerOptions {
  wait?: (milliseconds: number) => Promise<void>;
  checkpoint?: {
    saveRun(run: TeamRun): Promise<void>;
  };
}

interface MessageSender {
  sendMessage(session: string, message: SendInput): Promise<void>;
}

const MAX_ATTEMPTS = 3;

export class TaskRunner {
  constructor(
    private readonly orchestrator: Orchestrator,
    private readonly messages: MessageSender,
    private readonly options: TaskRunnerOptions = {},
  ) {}

  /** `abortSignal` (optional) lets the caller interrupt the in-flight agent — pause/cancel
   *  aborts it, which SIGTERMs the astraea child and reverts the task to pending (resumable). */
  async runTask(
    runId: string,
    taskId: string,
    executor: AgentExecutor,
    abortSignal?: AbortSignal,
  ): Promise<WorkflowTask> {
    this.orchestrator.startTask(runId, taskId);
    await this.checkpoint(runId);
    const controller = new AbortController();
    // Link the external abort (pause/cancel) to this task's controller so the executor's
    // child process is actually killed.
    const onAbort = () => controller.abort();
    if (abortSignal) {
      if (abortSignal.aborted) controller.abort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        this.orchestrator.recordTaskAttempt(runId, taskId);
        await this.checkpoint(runId);
        let result: AgentExecutionResult;
        try {
          const run = this.orchestrator.getRun(runId);
          const task = requireTask(run, taskId);
          result = await executor.execute({
            run,
            task,
            attempt,
            signal: controller.signal,
          });
        } catch (error) {
          // Interrupted by pause/cancel → revert to pending (resumable); don't retry or fail.
          if (abortSignal?.aborted) {
            this.orchestrator.resetTask(runId, taskId);
            await this.checkpoint(runId);
            throw new TaskAborted();
          }
          const executionError = normalizeError(error);
          if (isRetryable(executionError.kind) && attempt < MAX_ATTEMPTS) {
            await (this.options.wait ?? defaultWait)(250 * 2 ** (attempt - 1));
            continue;
          }
          this.orchestrator.recordTaskFailure(runId, taskId, {
            kind: executionError.kind,
            message: executionError.message,
          });
          await this.checkpoint(runId);
          if (this.orchestrator.getRun(runId).status === "running") {
            this.orchestrator.transition(runId, "paused");
            await this.checkpoint(runId);
          }
          throw executionError;
        }
        const completed = this.orchestrator.recordTaskResult(runId, taskId, result);
        await this.checkpoint(runId);
        await this.sendHandoffs(this.orchestrator.getRun(runId), completed);
        return completed;
      }
      throw new Error("unreachable");
    } finally {
      abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async sendHandoffs(run: TeamRun, completed: WorkflowTask): Promise<void> {
    const recipientIds = new Set(
      run.workflow.tasks
        .filter((task) => task.dependsOn.includes(completed.id))
        .map((task) => task.assigneeAgentId)
        .filter((agentId) => agentId !== completed.assigneeAgentId),
    );
    const artifactText =
      completed.result?.artifactPaths.length
        ? `Shared files: ${completed.result.artifactPaths.join(", ")}`
        : "No shared files.";

    for (const recipientId of recipientIds) {
      await this.messages.sendMessage(run.team.id, {
        from: agentName(completed.assigneeAgentId),
        to: agentName(recipientId),
        summary: completed.result?.summary ?? `${completed.title} completed`,
        body: `Task ${completed.title} completed. ${artifactText}`,
      });
    }
  }

  private async checkpoint(runId: string): Promise<void> {
    await this.options.checkpoint?.saveRun(this.orchestrator.getRun(runId));
  }
}

function requireTask(run: TeamRun, taskId: string): WorkflowTask {
  const task = run.workflow.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new Error(`unknown workflow task: ${taskId}`);
  return task;
}

function normalizeError(error: unknown): AgentExecutionError {
  if (error instanceof AgentExecutionError) return error;
  return new AgentExecutionError(
    "crash",
    error instanceof Error ? error.message : String(error),
  );
}

function isRetryable(kind: AgentExecutionErrorKind): boolean {
  return kind === "transient" || kind === "crash";
}

function agentName(agentId: string): string {
  return agentId.split("@")[0];
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
