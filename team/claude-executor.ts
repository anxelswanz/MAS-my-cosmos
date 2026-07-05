// Runs a task by spawning the real `claude` CLI (Claude Code) as a subprocess — the same
// "spawn CLI, stdin prompt, parse NDJSON stdout, inject our own MCP server so the CLI can
// call back into MyCosmos" pattern astraea-executor.ts already uses for astraea itself.
// The cosmos MCP server (team/mcp-server.ts) is provider-agnostic, so no server-side
// change is needed — Claude just gets pointed at the same /mcp/<team>/<agent> endpoint.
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

interface ClaudeAgentConfig {
  id: string;
  name: string;
  team: string;
  personality: string;
  model?: string;
}

export interface ClaudeExecutorOptions {
  rootDir: string;
  claudeBin?: string; // defaults to $MYCOSMOS_CLAUDE_BIN or "claude" (resolved via PATH)
  port?: string; // cosmos MCP HTTP port; defaults to $MYCOSMOS_TEAM_PORT or "8787"
  runner?: (spec: CliSpawnSpec) => Promise<CliSpawnResult>;
  loadAgent?: (agentId: string) => Promise<ClaudeAgentConfig>;
}

interface SessionFile {
  sessionId: string;
}

export class ClaudeCodeExecutor implements AgentExecutor {
  private readonly runner: (spec: CliSpawnSpec) => Promise<CliSpawnResult>;
  private readonly loadAgent: (agentId: string) => Promise<ClaudeAgentConfig>;
  private readonly claudeBin: string;
  private readonly port: string;

  constructor(private readonly options: ClaudeExecutorOptions) {
    this.runner = options.runner ?? spawnNdjsonCli;
    this.loadAgent = options.loadAgent ?? ((agentId) => this.loadAgentFile(agentId));
    this.claudeBin = options.claudeBin ?? process.env.MYCOSMOS_CLAUDE_BIN ?? "claude";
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
    const systemPrompt = buildIdentityPrompt(agent, role, context.run.team.name, soul);
    const taskPrompt = buildTaskPrompt(context, workspace, memory);
    const mcpConfig = JSON.stringify({
      mcpServers: { cosmos: { type: "http", url: this.mcpUrl(context.run.team.id, agent.name) } },
    });

    const baseArgs = [
      "-p",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--model",
      agent.model ?? "claude-sonnet-5",
      "--permission-mode",
      "bypassPermissions",
      "--setting-sources",
      "project,local",
      "--mcp-config",
      mcpConfig,
      "--strict-mcp-config",
      "--system-prompt",
      systemPrompt,
    ];

    const sessionFile = join(workdir, "claude-session.json");
    const priorSession = await this.readSession(sessionFile);

    let result = await this.run(baseArgs, priorSession, taskPrompt, workspace, context.signal);
    if (priorSession && !this.hasSessionInit(result)) {
      // Stale/corrupt session (CLI died before emitting anything) — retry fresh instead of
      // failing the task outright over a resume-only problem.
      result = await this.run(baseArgs, undefined, taskPrompt, workspace, context.signal);
    }

    const newSessionId = this.extractSessionId(result);
    if (newSessionId) await this.writeSession(sessionFile, newSessionId);

    return this.mapResult(result, context.task.title, workspace);
  }

  private async run(
    baseArgs: string[],
    resumeSessionId: string | undefined,
    stdin: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<CliSpawnResult> {
    const args = resumeSessionId ? [...baseArgs, "--resume", resumeSessionId] : baseArgs;
    return this.runner({ command: this.claudeBin, args, cwd, env: {}, stdin, signal });
  }

  private mcpUrl(teamId: string, agentName: string): string {
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(teamId)}/${encodeURIComponent(agentName)}`;
  }

  private hasSessionInit(result: CliSpawnResult): boolean {
    return result.events.some((e) => isRecord(e) && e.type === "system" && e.subtype === "init");
  }

  private extractSessionId(result: CliSpawnResult): string | undefined {
    const init = result.events.find((e) => isRecord(e) && e.type === "system" && e.subtype === "init");
    return isRecord(init) && typeof init.session_id === "string" ? init.session_id : undefined;
  }

  private mapResult(result: CliSpawnResult, taskTitle: string, workspace: string): AgentExecutionResult {
    const resultEvent = [...result.events].reverse().find((e) => isRecord(e) && e.type === "result");
    const text = isRecord(resultEvent) && typeof resultEvent.result === "string" ? resultEvent.result : "";

    if (!text) {
      throw new AgentExecutionError(
        "crash",
        result.stderr.trim() || result.stdout.trim() || `claude exited with code ${result.exitCode}`,
      );
    }

    const { summary, markerArtifacts } = parseResultMarker(text, taskTitle);
    const toolWrites = this.extractWsWritePaths(result.events);
    const markerUnderWs = markerArtifacts.filter((p) => !p.startsWith("/") && !p.includes(".."));
    return { summary, artifactPaths: toolWrites.length > 0 ? toolWrites : markerUnderWs };
  }

  /** Ground-truth artifacts: scan tool_use events for calls to the `ws_write` MCP tool
   *  (surfaced by Claude Code as `mcp__cosmos__ws_write`) and collect their `path` arg. */
  private extractWsWritePaths(events: unknown[]): string[] {
    const paths: string[] = [];
    for (const event of events) {
      if (!isRecord(event) || event.type !== "assistant") continue;
      const message = event.message;
      if (!isRecord(message) || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        if (typeof block.name !== "string" || !block.name.endsWith("ws_write")) continue;
        const input = block.input;
        if (isRecord(input) && typeof input.path === "string") paths.push(input.path);
      }
    }
    return paths;
  }

  private async readSession(sessionFile: string): Promise<string | undefined> {
    try {
      const parsed = JSON.parse(await readFile(sessionFile, "utf-8")) as SessionFile;
      return parsed.sessionId || undefined;
    } catch {
      return undefined;
    }
  }

  private async writeSession(sessionFile: string, sessionId: string): Promise<void> {
    await writeFile(sessionFile, JSON.stringify({ sessionId } satisfies SessionFile), "utf-8");
  }

  private async loadAgentFile(agentId: string): Promise<ClaudeAgentConfig> {
    const path = join(this.options.rootDir, "agents", safeName(agentId), "config.json");
    return JSON.parse(await readFile(path, "utf-8")) as ClaudeAgentConfig;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
