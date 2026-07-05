// Fans a task out to the right backend for the assignee agent — astraea/claude-code/codex
// all implement the same one-shot AgentExecutor interface (team/task-runner.ts), so the
// Orchestrator keeps its single `executor` while each agent picks its own backend via the
// `backend` field already on its config (src/types.ts Backend). Unregistered/unknown
// backends (hermes/raw-api today, or a corrupt agent config) fall back to astraea rather
// than failing the task outright.
import type { AgentExecutionContext, AgentExecutionResult, AgentExecutor } from "./task-runner.ts";

export interface AgentBackendLookup {
  readAgent(agentId: string): Promise<{ backend: string }>;
}

export class DispatchingExecutor implements AgentExecutor {
  constructor(
    private readonly agents: AgentBackendLookup,
    private readonly byBackend: Record<string, AgentExecutor>,
  ) {}

  async execute(context: AgentExecutionContext): Promise<AgentExecutionResult> {
    const backend = await this.resolveBackend(context.task.assigneeAgentId);
    const executor = this.byBackend[backend] ?? this.byBackend.astraea;
    return executor.execute(context);
  }

  private async resolveBackend(agentId: string): Promise<string> {
    try {
      return (await this.agents.readAgent(agentId)).backend;
    } catch {
      return "astraea";
    }
  }
}
