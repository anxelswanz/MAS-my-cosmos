import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildAgentPrompt, parseResultMarker, safeName } from "./agent-prompt.ts";
import {
  AgentExecutionError,
  type AgentExecutionContext,
  type AgentExecutionResult,
  type AgentExecutor,
} from "./task-runner.ts";

interface AgentRuntimeConfig {
  id: string;
  name: string;
  team: string;
  personality: string;
}

export interface AgentProcessSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  prompt: string;
  signal: AbortSignal;
}

interface AgentProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AgentProcessRunner {
  run(spec: AgentProcessSpec): Promise<AgentProcessResult>;
}

interface AstraeaExecutorOptions {
  rootDir: string;
  astraeaDir: string;
  processRunner?: AgentProcessRunner;
  loadAgent?: (agentId: string) => Promise<AgentRuntimeConfig>;
}

export class AstraeaExecutor implements AgentExecutor {
  private readonly processRunner: AgentProcessRunner;
  private readonly loadAgent: (agentId: string) => Promise<AgentRuntimeConfig>;

  constructor(private readonly options: AstraeaExecutorOptions) {
    this.processRunner = options.processRunner ?? new LocalProcessRunner();
    this.loadAgent = options.loadAgent ?? ((agentId) => this.loadAgentFile(agentId));
  }

  async execute(context: AgentExecutionContext): Promise<AgentExecutionResult> {
    const agent = await this.loadAgent(context.task.assigneeAgentId);
    const workdir = join(this.options.rootDir, "agents", safeName(agent.id), "workdir");
    // A run may point at an existing folder; otherwise use the default team workspace.
    const workspace =
      context.run.workspaceDir ?? join(this.options.rootDir, "teams", safeName(context.run.team.id), "workspace");
    await Promise.all([mkdir(workdir, { recursive: true }), mkdir(workspace, { recursive: true })]);
    await this.installMcp(workdir, context.run.team.id, agent.name);

    // Inject the agent's identity: SOUL.md (role/persona) + MEMORY.md (bounded notes).
    const [soul, memory] = await Promise.all([this.readDoc(agent.id, "SOUL.md"), this.readDoc(agent.id, "MEMORY.md")]);
    const prompt = buildAgentPrompt(context, agent, workspace, soul, memory);
    const resultFile = join(workdir, `result-${safeName(context.task.id)}.json`);
    // Run astraea in HEADLESS mode: it forces forge mode (writes/shell auto-approved, only
    // red-line paths blocked) and isInteractive:false, so no permission TUI ever appears in
    // an unattended sub-process. The task result is written to ASTRAEA_RESULT_FILE, not
    // stdout. This is astraea's own unattended-agent entrypoint — no astraea change needed.
    const result = await this.processRunner.run({
      command: "bun",
      args: [join(this.options.astraeaDir, "src", "cli.ts"), "--headless", "--task", context.task.id],
      cwd: workdir,
      env: {
        MYCOSMOS_AGENT_NAME: agent.name,
        MYCOSMOS_TEAM_SESSION: context.run.team.id,
        MYCOSMOS_TEAM_DIR: this.options.rootDir,
        MYCOSMOS_WORKSPACE: workspace,
        ASTRAEA_DISABLE_MEMORY_EXTRACT: "1",
        ASTRAEA_HEADLESS_TASK_ID: context.task.id,
        ASTRAEA_HEADLESS_PROMPT: prompt,
        ASTRAEA_RESULT_FILE: resultFile,
      },
      prompt,
      signal: context.signal,
    });

    const headless = await readHeadlessResult(resultFile);
    if (!headless) {
      // No result file → the process died before astraea could write one.
      throw new AgentExecutionError(
        "crash",
        result.stderr.trim() || result.stdout.trim() || `astraea exited with code ${result.exitCode}`,
      );
    }
    if (headless.failed) {
      throw new AgentExecutionError("crash", (headless.output ?? "").trim() || "astraea headless task failed");
    }
    return mapHeadlessResult(headless, workspace, context.task.title);
  }

  private async loadAgentFile(agentId: string): Promise<AgentRuntimeConfig> {
    const path = join(this.options.rootDir, "agents", safeName(agentId), "config.json");
    return JSON.parse(await readFile(path, "utf-8")) as AgentRuntimeConfig;
  }

  // Read an agent identity doc (SOUL.md / MEMORY.md) for prompt injection; "" when absent.
  private async readDoc(agentId: string, file: string): Promise<string> {
    try {
      return await readFile(join(this.options.rootDir, "agents", safeName(agentId), file), "utf-8");
    } catch {
      return "";
    }
  }

  private async installMcp(workdir: string, teamId: string, agentName: string): Promise<void> {
    const port = process.env.MYCOSMOS_TEAM_PORT ?? "8787";
    const url = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(teamId)}/${encodeURIComponent(agentName)}`;
    await writeFile(
      join(workdir, ".mcp.json"),
      JSON.stringify({ mcpServers: { cosmos: { type: "http", url } } }, null, 2),
      "utf-8",
    );
  }
}

class LocalProcessRunner implements AgentProcessRunner {
  run(spec: AgentProcessSpec): Promise<AgentProcessResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
      spec.signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    });
  }
}

interface HeadlessResult {
  output?: string;
  filesWritten?: string[];
  toolErrors?: string[];
  failed?: boolean;
}

/** Read astraea's headless result JSON; null if it was never written. */
async function readHeadlessResult(resultFile: string): Promise<HeadlessResult | null> {
  try {
    return JSON.parse(await readFile(resultFile, "utf-8")) as HeadlessResult;
  } catch {
    return null;
  }
}

/** Map a headless result to a task result. filesWritten is astraea's ground truth for
 *  artifacts; the summary prefers an explicit MYCOSMOS_RESULT line, else the free text. */
function mapHeadlessResult(
  res: HeadlessResult,
  workspace: string,
  taskTitle: string,
): AgentExecutionResult {
  const output = res.output ?? "";
  const { summary, markerArtifacts } = parseResultMarker(output, taskTitle);

  // Artifacts are ONLY files under the shared workspace. Internal files the agent may touch
  // (e.g. team inboxes at teams/<t>/inboxes/*.json) are not deliverables and are dropped.
  const prefix = workspace.endsWith("/") ? workspace : `${workspace}/`;
  const filesWritten = (res.filesWritten ?? [])
    .filter((f) => f.startsWith(prefix))
    .map((f) => f.slice(prefix.length));
  const markerUnderWs = markerArtifacts.filter((p) => !p.startsWith("/") && !p.includes(".."));
  return { summary, artifactPaths: filesWritten.length > 0 ? filesWritten : markerUnderWs };
}

export { safeName } from "./agent-prompt.ts";
