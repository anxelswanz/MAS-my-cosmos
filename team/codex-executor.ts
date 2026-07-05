// Runs a task by spawning the real `codex` CLI as a subprocess, mirroring claude-executor.ts:
// stdin prompt, --config mcp_servers.cosmos.* pointing back at MyCosmos's own MCP server,
// non-interactive sandboxed execution, session (here: "thread") resume across tasks.
//
// NOTE on the event schema: Codex CLI's `--json` output is Codex's own `{ id, msg: { type,
// ... } }` envelope; the exact field names below (session_configured/session_id,
// mcp_tool_call_end/tool/arguments, task_complete/last_agent_message) are the best available
// reading of that protocol but haven't been checked against a live `codex` binary in this
// environment. Verify against a real `codex exec --json` run before relying on this in
// production — if field names differ, only extractSessionId/extractFinalText/
// extractWsWritePaths below need to change.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildIdentityPrompt, buildTaskPrompt, parseResultMarker, readIdentityDoc, safeName } from "./agent-prompt.ts";
import { spawnNdjsonCli, type CliSpawnResult, type CliSpawnSpec } from "./cli-spawn.ts";
import {
  AgentExecutionError,
  type AgentExecutionContext,
  type AgentExecutionResult,
  type AgentExecutor,
} from "./task-runner.ts";

interface CodexAgentConfig {
  id: string;
  name: string;
  team: string;
  personality: string;
  model?: string;
}

export interface CodexExecutorOptions {
  rootDir: string;
  codexBin?: string; // defaults to $MYCOSMOS_CODEX_BIN or "codex" (resolved via PATH)
  port?: string; // cosmos MCP HTTP port; defaults to $MYCOSMOS_TEAM_PORT or "8787"
  runner?: (spec: CliSpawnSpec) => Promise<CliSpawnResult>;
  loadAgent?: (agentId: string) => Promise<CodexAgentConfig>;
}

interface SessionFile {
  threadId: string;
}

export class CodexExecutor implements AgentExecutor {
  private readonly runner: (spec: CliSpawnSpec) => Promise<CliSpawnResult>;
  private readonly loadAgent: (agentId: string) => Promise<CodexAgentConfig>;
  private readonly codexBin: string;
  private readonly port: string;

  constructor(private readonly options: CodexExecutorOptions) {
    this.runner = options.runner ?? spawnNdjsonCli;
    this.loadAgent = options.loadAgent ?? ((agentId) => this.loadAgentFile(agentId));
    this.codexBin = options.codexBin ?? process.env.MYCOSMOS_CODEX_BIN ?? "codex";
    this.port = options.port ?? process.env.MYCOSMOS_TEAM_PORT ?? "8787";
  }

  async execute(context: AgentExecutionContext): Promise<AgentExecutionResult> {
    const agent = await this.loadAgent(context.task.assigneeAgentId);
    const workspace =
      context.run.workspaceDir ?? join(this.options.rootDir, "teams", safeName(context.run.team.id), "workspace");
    const workdir = join(this.options.rootDir, "agents", safeName(agent.id), "workdir");
    await Promise.all([mkdir(workspace, { recursive: true }), mkdir(workdir, { recursive: true })]);

    const [soul, memory] = await Promise.all([
      readIdentityDoc(this.options.rootDir, agent.id, "SOUL.md"),
      readIdentityDoc(this.options.rootDir, agent.id, "MEMORY.md"),
    ]);
    const role = context.run.team.members.find((m) => m.agentId === agent.id)?.role ?? "member";
    const developerInstructions = buildIdentityPrompt(agent, role, context.run.team.name, soul);
    const taskPrompt = buildTaskPrompt(context, workspace, memory);
    const mcpUrl = this.mcpUrl(context.run.team.id, agent.name);

    const sessionFile = join(workdir, "codex-session.json");
    const priorThreadId = await this.readSession(sessionFile);

    const args = this.buildArgs(agent.model, developerInstructions, mcpUrl, workspace, priorThreadId);
    const result = await this.runner({ command: this.codexBin, args, cwd: workspace, env: {}, stdin: taskPrompt, signal: context.signal });

    const newThreadId = this.extractSessionId(result);
    if (newThreadId) await this.writeSession(sessionFile, newThreadId);

    return this.mapResult(result, context.task.title);
  }

  private buildArgs(
    model: string | undefined,
    developerInstructions: string,
    mcpUrl: string,
    workspace: string,
    resumeThreadId: string | undefined,
  ): string[] {
    const shared = [
      "--json",
      "--model",
      model ?? "gpt-5-codex",
      "--config",
      'sandbox_mode="workspace-write"',
      "--config",
      'approval_policy="never"',
      "--config",
      `mcp_servers.cosmos.url="${mcpUrl}"`,
      "--config",
      "mcp_servers.cosmos.enabled=true",
    ];
    if (resumeThreadId) {
      // `resume` is a subcommand, not a flag, and can't re-take --sandbox/--add-dir.
      return ["exec", "resume", resumeThreadId, ...shared, "--", "-"];
    }
    return [
      "exec",
      ...shared,
      "--config",
      `developer_instructions="${escapeConfigString(developerInstructions)}"`,
      "--sandbox",
      "workspace-write",
      "--add-dir",
      workspace,
      "--",
      "-",
    ];
  }

  private mcpUrl(teamId: string, agentName: string): string {
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(teamId)}/${encodeURIComponent(agentName)}`;
  }

  private extractSessionId(result: CliSpawnResult): string | undefined {
    const configured = result.events.find((e) => msgType(e) === "session_configured");
    const msg = isRecord(configured) ? configured.msg : undefined;
    return isRecord(msg) && typeof msg.session_id === "string" ? msg.session_id : undefined;
  }

  private mapResult(result: CliSpawnResult, taskTitle: string): AgentExecutionResult {
    const complete = [...result.events].reverse().find((e) => msgType(e) === "task_complete");
    const msg = isRecord(complete) ? complete.msg : undefined;
    const text = isRecord(msg) && typeof msg.last_agent_message === "string" ? msg.last_agent_message : "";

    if (!text) {
      throw new AgentExecutionError(
        "crash",
        result.stderr.trim() || result.stdout.trim() || `codex exited with code ${result.exitCode}`,
      );
    }

    const { summary, markerArtifacts } = parseResultMarker(text, taskTitle);
    const toolWrites = this.extractWsWritePaths(result.events);
    const markerUnderWs = markerArtifacts.filter((p) => !p.startsWith("/") && !p.includes(".."));
    return { summary, artifactPaths: toolWrites.length > 0 ? toolWrites : markerUnderWs };
  }

  /** Ground-truth artifacts: scan mcp_tool_call_end events for the `ws_write` tool and
   *  collect the `path` argument. */
  private extractWsWritePaths(events: unknown[]): string[] {
    const paths: string[] = [];
    for (const event of events) {
      if (msgType(event) !== "mcp_tool_call_end") continue;
      const msg = isRecord(event) ? event.msg : undefined;
      if (!isRecord(msg) || typeof msg.tool !== "string" || !msg.tool.endsWith("ws_write")) continue;
      const args = msg.arguments;
      if (isRecord(args) && typeof args.path === "string") paths.push(args.path);
    }
    return paths;
  }

  private async readSession(sessionFile: string): Promise<string | undefined> {
    try {
      const parsed = JSON.parse(await readFile(sessionFile, "utf-8")) as SessionFile;
      return parsed.threadId || undefined;
    } catch {
      return undefined;
    }
  }

  private async writeSession(sessionFile: string, threadId: string): Promise<void> {
    await writeFile(sessionFile, JSON.stringify({ threadId } satisfies SessionFile), "utf-8");
  }

  private async loadAgentFile(agentId: string): Promise<CodexAgentConfig> {
    const path = join(this.options.rootDir, "agents", safeName(agentId), "config.json");
    return JSON.parse(await readFile(path, "utf-8")) as CodexAgentConfig;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function msgType(event: unknown): string | undefined {
  if (!isRecord(event) || !isRecord(event.msg)) return undefined;
  return typeof event.msg.type === "string" ? event.msg.type : undefined;
}

function escapeConfigString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
