// OrchestrationRuntime — the single assembly point that turns the MAS kernel
// (Orchestrator + stores + executor + TaskRunner) into one driveable runtime.
// This is what unifies everything under the Orchestrator: there is no per-agent
// task path anymore — all work flows through create → plan → approve → start.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { AgentStore } from "./agent-store.ts";
import { AstraeaExecutor, safeName } from "./astraea-executor.ts";
import { readAstraeaEnvCredentials } from "./astraea-env.ts";
import { ClaudeCodeExecutor } from "./claude-executor.ts";
import { CodexExecutor } from "./codex-executor.ts";
import { DispatchingExecutor } from "./dispatching-executor.ts";
import { createPlannerLLM, type PlannerCredentials } from "./llm-factory.ts";
import { Orchestrator, type TeamRunStatus } from "./orchestrator.ts";
import { OrchestratorStore } from "./orchestrator-store.ts";
import type { CollaborationMode, CreateTeamRunInput, ScrumState, TeamMemberAssignment, TeamRun, WorkflowTask } from "./orchestration-types.ts";
import { Planner, normalizeProposal, proposalToRunInput, type AvailableAgent, type LLMClient, type PlanConstraints } from "./planner.ts";
import { proposeScrum, scrumToRunInput } from "./scrum-planner.ts";
import { runScrumLoop, type ScrumDeps } from "./scrum-runtime.ts";
import { LocalCommandRunner, type CommandRunner } from "./command-runner.ts";
import { TeamStore } from "./store.ts";
import { TaskAborted, TaskRunner, type AgentExecutor } from "./task-runner.ts";
import { validateWorkflow } from "./workflow.ts";
import { ChatStore, type ChatMention, type ChatMessage } from "./chat-store.ts";
import { groupByLinks, planChainFromMentions, routeChat, stripMentions, type ChainStep, type ChatAction, type RunView } from "./chat-router.ts";

export interface OrchestrationRuntimeOptions {
  root: string;
  astraeaDir?: string;
  executor?: AgentExecutor; // injectable for tests; defaults to AstraeaExecutor
  llm?: LLMClient; // default planner LLM (last-resort fallback); optional
  // Builds a planner LLM from per-request credentials (the lead agent's provider/model/key).
  // Injectable for tests; defaults to the real multi-provider factory.
  plannerFactory?: (creds: PlannerCredentials) => LLMClient;
  // Global astraea provider config; the Planner reuses it when no agent key is supplied.
  astraeaEnvPath?: string;
  // Runs Scrum acceptance commands for an objective verdict. Injectable for tests.
  commandRunner?: CommandRunner;
  // Chat-room transcript DB. Defaults to <root>/chat.db; pass ":memory:" in tests.
  chatDbPath?: string;
}

/** Append-only, monotonically-sequenced event for the Activity Dock / control API.
 *  The dock is a human-readable COLLABORATION log: `summary` is a ready-to-read sentence
 *  (agent-authored content + Orchestrator-added routing). `actor`/`target`/`kind` are the
 *  machine-readable fields that drive the agent handoff edges + highlighting. Team-level
 *  lifecycle events (team_created/started/completed) carry no actor. */
export interface OrchestrationEvent {
  seq: number;
  runId: string;
  type: string;
  summary: string;
  taskId?: string;
  actor?: string; // agent id that initiated this step
  target?: string; // agent id it handed off / messaged (if any)
  kind?: "started" | "handoff" | "done" | "message" | "lifecycle";
  timestamp: number;
}

// Event kinds that also belong in the Group Chat as Worklog (task lifecycle + agent comms).
const WORKLOG_KINDS = new Set<NonNullable<OrchestrationEvent["kind"]>>([
  "started",
  "done",
  "handoff",
  "message",
]);

const TERMINAL_STATUSES = new Set<TeamRunStatus>(["completed", "failed", "cancelled"]);

// Cheap "chat vs task" classifier (Doc §D 智能判断). A message reads as chat (→ just reply) when
// it's a greeting/thanks/ack or a status question; otherwise, if it @s someone with real content,
// it reads as an actionable request (→ dispatch a task). Heuristic on purpose: zero latency, no key.
function isChattyMessage(body: string): boolean {
  const t = body.replace(/@[A-Za-z0-9_-]+/g, "").trim();
  if (!t) return true;
  if (/[?？]\s*$/.test(t)) return true; // a question with an explicit mark
  if (/[吗呢]\s*$/.test(t)) return true; // a Chinese yes/no or mild question — often has no "？" at all
  // Leading interrogative — "为什么你觉得..." reads as a question well before any trailing
  // particle/mark, and plenty of genuine Chinese questions never get one at all.
  if (/^(为什么|为何|难道|是不是|是否)/.test(t)) return true;
  // Greeting / thanks / ack / status prefix. No \b — Chinese chars aren't \w, so \b never matches
  // after them (that was the bug where "你好" got treated as a task).
  return /^(hi|hello|hey|ok|你好|您好|哈喽|在吗|在不在|谢谢|多谢|辛苦|收到|好的|好嘞|行|进度|怎么样|咋样|如何|什么情况|情况如何|status)/i.test(
    t,
  );
}

interface ChatIntent {
  mentions: ChatMention[]; // filtered: has a resolved agentId and isn't the "*" broadcast sentinel
  isBroadcast: boolean;
  instruction: string;
  // An @'d, non-chatty request reads as an actionable dispatch, not just a reply (Doc §D).
  // Pulled out of sendTeamChat so the frontend can ask "confirm before actually running this
  // as a task?" via classifyChatIntent() BEFORE anything is sent — same rule, zero side effects.
  workLike: boolean;
}

function deriveChatIntent(body: string, rawMentions: ChatMention[]): ChatIntent {
  const mentions = rawMentions.filter((m) => m.agentId && m.agentId !== "*");
  const isBroadcast = /@all\b/i.test(body) || rawMentions.some((m) => m.agentId === "*");
  const instruction = stripMentions(body, mentions);
  const workLike = !isBroadcast && mentions.length > 0 && instruction.length >= 2 && !isChattyMessage(body);
  return { mentions, isBroadcast, instruction, workLike };
}

export class OrchestrationRuntime {
  private readonly events: OrchestrationEvent[] = [];
  // Per-run abort controllers so pause/cancel can interrupt the in-flight agent.
  private readonly runControllers = new Map<string, AbortController>();
  // Scrum runs need an LLM DURING execution (contract negotiation / eval feedback), but creds
  // only arrive at propose time. Stash the built client in memory (never persisted — secrets
  // stay in RAM, consistent with the sidecar-lives execution model).
  private readonly scrumLLMs = new Map<string, LLMClient>();
  // Runs whose scheduling loop was asked to re-scan (a chat-injected task landed while the loop
  // was draining/completing). Consulted at the loop's exit points so no injected task is stranded.
  private readonly schedulingWake = new Set<string>();

  private constructor(
    private readonly orchestrator: Orchestrator,
    private readonly store: OrchestratorStore,
    private readonly runner: TaskRunner,
    private readonly executor: AgentExecutor,
    private readonly planner: Planner | null,
    private readonly agents: AgentStore,
    private readonly plannerFactory: (creds: PlannerCredentials) => LLMClient,
    private readonly astraeaEnvPath: string,
    private readonly commands: CommandRunner,
    private readonly root: string,
    private readonly teams: TeamStore,
    private readonly chat: ChatStore,
  ) {}

  private emit(
    runId: string,
    type: string,
    summary: string,
    extra?: { taskId?: string; actor?: string; target?: string; kind?: OrchestrationEvent["kind"] },
  ): void {
    this.events.push({
      seq: this.events.length + 1,
      runId,
      type,
      summary,
      taskId: extra?.taskId,
      actor: extra?.actor,
      target: extra?.target,
      kind: extra?.kind,
      timestamp: Date.now(),
    });
    // Surface the activity feed in the team's Group Chat. Agent-to-agent COMMUNICATION (handoff /
    // message) and an agent's own completion are posted as agent-authored MESSAGE bubbles (the user
    // wants "@agent 发消息的形式", not dim narration); pure status (task started) stays as Worklog.
    if (extra?.kind && WORKLOG_KINDS.has(extra.kind)) {
      const teamId = this.teamIdOf(runId);
      if (teamId) {
        const asMessage = (extra.kind === "handoff" || extra.kind === "message" || extra.kind === "done") && extra.actor;
        if (asMessage) {
          const author = extra.actor!.split("@")[0];
          const lead = new RegExp(`^@?${author.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`);
          this.chat.append({ teamId, runId, author, body: summary.replace(lead, ""), kind: "agent" });
        } else {
          this.chat.append({ teamId, runId, author: "system", body: summary, kind: "system" });
        }
      }
    }
  }

  /** Record an inter-agent message (from the Team MCP send_message path) as a communication
   *  event — this is the dashed "communication channel" between agents. actor/target are
   *  full agent ids so the canvas can draw the dashed edge. */
  recordMessage(runId: string, from: string, to: string, summary: string): void {
    const fromName = from.split("@")[0];
    if (to === "*") {
      this.emit(runId, "message", `@${fromName} 广播：${summary}`, { actor: from, kind: "message" });
    } else {
      const toName = to.split("@")[0];
      this.emit(runId, "message", `@${fromName} → @${toName}：${summary}`, { actor: from, target: to, kind: "message" });
    }
  }

  /** Route an MCP send_message (identified by team + agent NAMES) to the team's active run,
   *  reconstructing full agent ids so it links to the canvas nodes. */
  recordTeamMessage(teamId: string, fromName: string, toName: string, summary: string): void {
    const terminal = new Set<TeamRunStatus>(["completed", "failed", "cancelled"]);
    const active = this.orchestrator.snapshot().find((r) => r.team.id === teamId && !terminal.has(r.status));
    if (!active || !summary) return;
    const from = `${fromName}@${teamId}`;
    const to = toName === "*" ? "*" : `${toName}@${teamId}`;
    this.recordMessage(active.id, from, to, summary);
  }

  /** Fine-grained agent activity (from the Team MCP tool calls) → a detailed, real-time line
   *  in the Activity Dock so the user sees what each agent is actually doing right now. */
  recordActivity(teamId: string, agentName: string, action: string, detail: string): void {
    const terminal = new Set<TeamRunStatus>(["completed", "failed", "cancelled"]);
    const active = this.orchestrator.snapshot().find((r) => r.team.id === teamId && !terminal.has(r.status));
    if (!active) return;
    const actor = `${agentName}@${teamId}`;
    const verb: Record<string, string> = {
      write: "写入",
      read: "读取",
      list: "查看",
      remember: "记下",
      recall: "检索",
    };
    this.emit(active.id, `activity_${action}`, `@${agentName} ${verb[action] ?? action} ${detail}`, {
      actor,
      kind: "message",
    });
  }

  /** Events with seq strictly greater than `since` (0 = all). */
  getEvents(since = 0): OrchestrationEvent[] {
    return this.events.filter((e) => e.seq > since);
  }

  // ---- Chat room ---------------------------------------------------------------------------
  // The chat room is the human's control surface over a live run: @mentions dispatch work,
  // hand it off, or ask a busy agent where it's at. Everything is persisted (chat-store) so the
  // transcript survives reloads, unlike the in-memory event stream.

  /** Chat messages for a run with seq > `since` (0 = all). */
  getChat(runId: string, since = 0): ChatMessage[] {
    return this.chat.since(runId, since);
  }

  /** Handle a human chat line: persist it, route @mentions to actions, execute them, and return
   *  every message appended during the turn (the human line + any system/status replies). */
  /**
   * Bootstrap a brand-new run straight from a canvas @mention — no Planner, no review panel. The
   * text after the @names is the instruction. Agents the user wired together on the board (`links`)
   * share ONE task; every other @mentioned agent gets its own independent task. The run is driven
   * to `running` immediately (draft → planning → awaiting_approval → running). This is the
   * "画布上不需要任务，@ 一下就开干" path — distinct from sendChat, which grows an existing run.
   */
  async bootstrapChat(input: {
    author?: string;
    body: string;
    mentions?: ChatMention[];
    links?: [string, string][];
  }): Promise<{ run: TeamRun; messages: ChatMessage[] }> {
    const mentions = (input.mentions ?? []).filter((m) => m.agentId);
    if (mentions.length === 0) throw new Error("没有可派活的 @成员");
    // Unique mentioned agents in first-appearance order (the first = team lead).
    const seen = new Set<string>();
    const ordered = mentions.filter((m) => !seen.has(m.agentId) && seen.add(m.agentId));
    const instruction = stripMentions(input.body, mentions) || "开始一项新任务";

    // Q9: none of the agents may already be busy in another active run.
    for (const m of ordered) this.assertAgentFree(m.agentId, "");

    const ids = ordered.map((m) => m.agentId);
    const groups = groupByLinks(ids, input.links ?? []);
    const members: TeamMemberAssignment[] = ordered.map((m, i) => ({
      agentId: m.agentId,
      role: i === 0 ? "lead" : "collaborator",
    }));

    // One task per group: connected agents collaborate on a shared task (its representative runs it,
    // the rest ride along on the team); a lone agent gets an independent task. `cr` (协作精炼) flags
    // the multi-member ones as collaborative.
    const tasks: WorkflowTask[] = groups.map((g) => {
      const t = buildChatTask(instruction, g[0], []);
      return g.length > 1 ? { ...t, decision: "cr" as const } : t;
    });

    const runInput: CreateTeamRunInput = {
      team: {
        id: `chat-${randomUUID().slice(0, 8)}`,
        name: clip(instruction, 20) || "快速任务",
        leadAgentId: ids[0],
        members,
      },
      objective: instruction,
      workflow: { id: randomUUID(), version: 1, tasks },
    };

    const run = this.orchestrator.createRun(runInput);
    await this.store.saveRun(run);
    const userLine = this.chat.append({ teamId: run.team.id, runId: run.id, author: input.author || "you", body: input.body, kind: "user", mentions });
    const groupNote = groups
      .map((g) => (g.length > 1 ? `@${g.map((id) => id.split("@")[0]).join(" + @")} 协作` : `@${g[0].split("@")[0]}`))
      .join("；");
    const sys = this.system(run.id, `🚀 已直接派活：${groupNote} —— 「${clip(instruction, 40)}」`);

    // Skip the review UI: walk straight to running (each hop is a legal state-machine transition).
    await this.persistTransition(run.id, "planning");
    await this.persistTransition(run.id, "awaiting_approval");
    await this.start(run.id);

    return { run: this.getRun(run.id), messages: [userLine, sys] };
  }

  async sendChat(
    runId: string,
    input: { author?: string; body: string; mentions?: ChatMention[] },
  ): Promise<ChatMessage[]> {
    const run = this.orchestrator.getRun(runId); // throws on unknown run
    const mentions = input.mentions ?? [];
    const appended: ChatMessage[] = [
      this.chat.append({ teamId: this.teamIdOf(runId), runId, author: input.author || "you", body: input.body, kind: "user", mentions }),
    ];

    const view = this.runView(run);

    // 智能判断 (same rule as sendTeamChat, Doc §D): a chatty message — a question, greeting,
    // ack, status check — never spawns a task just because it @mentions an idle member.
    // routeChat has no "not a task" case; it always falls through to new_task for an idle
    // mention, so we short-circuit here instead of routing at all.
    if (mentions.length > 0 && isChattyMessage(input.body)) {
      const llm = this.resolveLLM();
      for (const m of mentions) {
        if (!m.agentId) continue;
        const busy = view.tasks.some((t) => t.assigneeAgentId === m.agentId && t.status === "running");
        if (busy) continue; // its run loop will surface the mailbox message
        const reply = await this.quickReply({ id: run.team.id, name: run.team.name }, m, input.body, llm).catch(() => null);
        if (reply) appended.push(this.chat.append({ teamId: this.teamIdOf(runId), runId, author: m.name, body: reply, kind: "agent" }));
      }
      return appended;
    }

    for (const action of routeChat({ body: input.body, mentions }, view)) {
      appended.push(...(await this.applyChatAction(runId, action)));
    }
    return appended;
  }

  /** Read a whole team's Group Chat (across all runs + run-less lines), seq > since. */
  getTeamChat(teamId: string, since = 0): ChatMessage[] {
    return this.chat.sinceTeam(teamId, since);
  }

  /**
   * Send a message into a Team's Group Chat — the run-less path that fixes "发不出去". Routing
   * (Doc §E): `@all` → broadcast to every member's mailbox; `@name...` → those members; no @ →
   * the Leader (there's always a recipient). Delivery is the Claude Code file mailbox. Idle
   * recipients have no run loop reading their inbox, so we actively generate a quick reply now
   * ("收到就尽快回")；busy ones read it at their run's next checkpoint.
   */
  /** Same classification sendTeamChat uses to decide chat-vs-task, exposed with zero side
   *  effects so the frontend can preview it — "this looks like a task, dispatch it?" — before
   *  actually sending anything. */
  classifyChatIntent(input: { body: string; mentions?: ChatMention[] }): { workLike: boolean; instruction: string } {
    const { workLike, instruction } = deriveChatIntent(input.body, input.mentions ?? []);
    return { workLike, instruction };
  }

  async sendTeamChat(input: {
    team: { id: string; name: string; leaderId: string; members: { agentId: string; name: string }[] };
    author?: string;
    body: string;
    mentions?: ChatMention[];
    planner?: PlannerCredentials; // optional creds to power the quick reply (else astraea .env)
    // The user declined the "dispatch this as a task?" confirmation (classifyChatIntent said
    // workLike) — reply in chat regardless of how this message classifies.
    forceChat?: boolean;
  }): Promise<{ messages: ChatMessage[]; runId: string | null }> {
    const { team } = input;
    const author = input.author || "you";
    const intent = deriveChatIntent(input.body, input.mentions ?? []);
    const { mentions, isBroadcast } = intent;
    const nameOf = (agentId: string) =>
      team.members.find((m) => m.agentId === agentId)?.name ?? agentId.split("@")[0];

    // The run this send dispatched to (created or grown), so the frontend can attach the canvas.
    let dispatchedRunId: string | null = null;
    const appended: ChatMessage[] = [
      this.chat.append({ teamId: team.id, author, body: input.body, kind: "user", mentions }),
    ];

    // Resolve recipients.
    let recipients: { agentId: string; name: string }[];
    if (isBroadcast) {
      recipients = team.members.filter((m) => m.name !== author);
    } else if (mentions.length) {
      recipients = mentions.map((m) => ({ agentId: m.agentId, name: nameOf(m.agentId) }));
    } else {
      const lead = team.members.find((m) => m.agentId === team.leaderId);
      recipients = lead ? [lead] : team.members.slice(0, 1);
    }
    if (recipients.length === 0) return { messages: appended, runId: null }; // empty team

    // Deliver to each recipient's file mailbox (environment-mediated).
    const summary = clip(input.body, 60) || "(消息)";
    for (const r of recipients) {
      await this.teams
        .sendMessage(team.id, { from: author, to: r.name, summary, body: input.body })
        .catch(() => {});
    }

    if (intent.workLike && !input.forceChat) {
      const activeRun = this.orchestrator
        .snapshot()
        .find((r) => r.team.id === team.id && !TERMINAL_STATUSES.has(r.status));
      if (activeRun) {
        // Grow the live run with a proper collaboration CHAIN (same rule as bootstrap), so
        // "@A 写诗 然后给 @B 评价" adds A→B with a real dependency even mid-run.
        appended.push(...(await this.growRunWithChain(activeRun.id, planChainFromMentions({ body: input.body, mentions }))));
        dispatchedRunId = activeRun.id;
      } else {
        // No run yet → bootstrap one under this team and start it (fire-and-forget execution).
        const boot = await this.bootstrapTeamRun(team, input.body, mentions);
        appended.push(...boot.messages);
        dispatchedRunId = boot.runId;
      }
      return { messages: appended, runId: dispatchedRunId };
    }

    // Otherwise it's conversation → quick reply from idle recipients.
    const llm = this.resolveLLM(input.planner);
    for (const r of recipients) {
      if (this.isAgentBusy(r.agentId)) continue; // its run loop will surface the mailbox message
      const reply = await this.quickReply(team, r, input.body, llm).catch(() => null);
      if (reply) appended.push(this.chat.append({ teamId: team.id, author: r.name, body: reply, kind: "agent" }));
    }
    return { messages: appended, runId: null };
  }

  /** The small RunView the chat router consumes (members + task statuses). */
  private runView(run: TeamRun): RunView {
    return {
      memberAgentIds: new Set(run.team.members.map((m) => m.agentId)),
      tasks: run.workflow.tasks.map((t) => ({
        id: t.id,
        assigneeAgentId: t.assigneeAgentId,
        status: t.status,
        completedAt: t.result?.completedAt,
      })),
    };
  }

  /**
   * Bootstrap a run for a Team straight from a Group Chat request, and start it. Reuses the chat
   * router to turn "@X 做 Y / @X 交接给 @Y" into the initial task(s), keeps the run under the REAL
   * team id (so its Group Chat + team memory accumulate), and starts execution fire-and-forget so
   * the send returns immediately — progress then streams back as Worklog (started → done).
   */
  private async bootstrapTeamRun(
    team: { id: string; name: string; leaderId: string; members: { agentId: string; name: string }[] },
    body: string,
    mentions: ChatMention[],
  ): Promise<{ messages: ChatMessage[]; runId: string | null }> {
    const instruction = stripMentions(body, mentions) || "开始一项任务";
    // Build an ordered task CHAIN so multi-agent requests actually collaborate: "@A 写诗 然后发给
    // @B 评价" → A writes (no dep) → B evaluates (depends on A). When A finishes, the runtime hands
    // its output to B's mailbox (existing downstream-handoff), so B genuinely consumes A's work.
    const steps = planChainFromMentions({ body, mentions });
    const tasks: WorkflowTask[] = [];
    let prevId: string | null = null;
    for (const s of steps) {
      const t = buildChatTask(s.instructions || "承接上一步的产出继续推进", s.agentId, prevId ? [prevId] : []);
      tasks.push(t);
      prevId = t.id;
    }
    if (tasks.length === 0) return { messages: [], runId: null };

    const leaderId = team.leaderId || team.members[0]?.agentId || "";
    const members: TeamMemberAssignment[] = team.members.map((m) => ({
      agentId: m.agentId,
      role: m.agentId === leaderId ? "lead" : "member",
    }));
    const runInput: CreateTeamRunInput = {
      team: { id: team.id, name: team.name, leadAgentId: leaderId, members },
      objective: instruction,
      workflow: { id: randomUUID(), version: 1, tasks },
    };

    const run = this.orchestrator.createRun(runInput);
    await this.store.saveRun(run);
    // Show the chain so the user sees who does what: "@lead 写诗 → @worker 评价".
    const chainText = steps
      .map((s) => `@${s.name}${s.instructions ? " " + clip(s.instructions, 16) : ""}`)
      .join(" → ");
    const sys = this.system(run.id, `🚀 已派活：${chainText}`);

    await this.persistTransition(run.id, "planning");
    await this.persistTransition(run.id, "awaiting_approval");
    void this.start(run.id).catch((err) =>
      this.emit(run.id, "start_failed", `启动失败：${err instanceof Error ? err.message : String(err)}`, { kind: "lifecycle" }),
    );
    return { messages: [sys], runId: run.id };
  }

  /** Grow a LIVE run with a collaboration chain: join each member and inject its task, chained so
   *  step i depends on step i-1 (A finishes → the runtime hands its output to B's mailbox). */
  private async growRunWithChain(runId: string, steps: ChainStep[]): Promise<ChatMessage[]> {
    if (steps.length === 0) return [];
    let prevId: string | null = null;
    for (const s of steps) {
      await this.joinMember(runId, s.agentId, "collaborator");
      const task = buildChatTask(s.instructions || "承接上一步的产出继续推进", s.agentId, prevId ? [prevId] : []);
      await this.injectTask(runId, task);
      prevId = task.id;
    }
    const chainText = steps
      .map((s) => `@${s.name}${s.instructions ? " " + clip(s.instructions, 16) : ""}`)
      .join(" → ");
    return [this.system(runId, `➕ 追加任务：${chainText}`)];
  }

  /** Is this agent currently running a task in any non-terminal run? */
  private isAgentBusy(agentId: string): boolean {
    const terminal = new Set<TeamRunStatus>(["completed", "failed", "cancelled"]);
    for (const run of this.orchestrator.snapshot()) {
      if (terminal.has(run.status)) continue;
      if (run.workflow.tasks.some((t) => t.assigneeAgentId === agentId && t.status === "running")) return true;
    }
    return false;
  }

  /** A short, in-character reply from an idle member. Never silent: with no LLM available we still
   *  post an acknowledgement so the user sees the agent received the message. */
  private async quickReply(
    team: { id: string; name: string },
    member: { agentId: string; name: string },
    incoming: string,
    llm: LLMClient | null,
  ): Promise<string | null> {
    if (!llm) return "收到（当前没有配置可用模型，等你给我接上就能正式干活）。";
    const profile = await this.agentProfile(member.agentId);
    const recent = this.chat
      .sinceTeam(team.id, 0)
      .slice(-8)
      .map((m) => `${m.author}: ${m.body}`)
      .join("\n");
    const system =
      `你是团队「${team.name}」的成员「${member.name}」。${profile ? "你的画像：" + profile + "。" : ""}` +
      `你现在空闲（手头没有正在跑的任务）。用简洁自然的中文口语回复刚收到的这条消息；` +
      `如果这件事需要你真正动手去做，用一两句说明你打算怎么做，但不要假装已经做完。不要输出任何 Markdown 标记。`;
    const prompt = `最近的群聊：\n${recent || "（暂无）"}\n\n刚收到：${incoming}\n\n你的回复：`;
    const out = (await llm.complete({ system, prompt })).trim();
    return out.slice(0, 800) || null;
  }

  private async applyChatAction(runId: string, action: ChatAction): Promise<ChatMessage[]> {
    switch (action.type) {
      case "message": {
        const run = this.orchestrator.getRun(runId);
        await this.teams.sendMessage(run.team.id, {
          from: "you",
          to: action.name,
          summary: clip(action.text, 60),
          body: action.text,
        });
        return [this.system(runId, `📨 已投递给 @${action.name} 的收件箱，他下次查看时会读到`)];
      }
      case "status": {
        const body = this.liveStatus(runId, action.agentId);
        return [this.chat.append({ teamId: this.teamIdOf(runId), runId, author: action.name, body, kind: "agent" })];
      }
      case "join": {
        await this.joinMember(runId, action.agentId, "collaborator");
        // Assist runs alongside the current task (no dependency) — that's what "一起干" means.
        const task = buildChatTask(action.instructions, action.agentId, []);
        await this.injectTask(runId, task);
        return [this.system(runId, `➕ 已把 @${action.name} 拉进来协助当前任务：「${task.title}」`)];
      }
      case "new_task": {
        await this.joinMember(runId, action.agentId, "collaborator");
        const task = buildChatTask(action.instructions, action.agentId, []);
        await this.injectTask(runId, task);
        return [this.system(runId, `🆕 已把 @${action.name} 拉进来，新建任务：「${task.title}」`)];
      }
      case "handoff": {
        await this.joinMember(runId, action.agentId, "collaborator");
        const deps = action.dependsOnTaskId ? [action.dependsOnTaskId] : [];
        const task = buildChatTask(action.instructions, action.agentId, deps);
        await this.injectTask(runId, task);
        const waitNote = deps.length ? "（等上游完成后自动开始）" : "";
        return [this.system(runId, `➜ 交接给 @${action.name}：「${task.title}」${waitNote}`)];
      }
    }
  }

  /** The team a run belongs to — used to file run chat into the team's Group Chat too. */
  private teamIdOf(runId: string): string {
    try {
      return this.orchestrator.getRun(runId).team.id;
    } catch {
      return "";
    }
  }

  private system(runId: string, body: string): ChatMessage {
    return this.chat.append({ teamId: this.teamIdOf(runId), runId, author: "system", body, kind: "system" });
  }

  /** A human-readable snapshot of what an agent is doing right now, assembled from its task
   *  status + the last few activity events. Powers the "@busy 问进度" auto-reply — we never
   *  interrupt the running agent (it's a one-shot subprocess), we just report what's visible. */
  private liveStatus(runId: string, agentId: string): string {
    const run = this.orchestrator.getRun(runId);
    const mine = run.workflow.tasks.filter((t) => t.assigneeAgentId === agentId);
    const running = mine.find((t) => t.status === "running");
    const recent = this.events
      .filter((e) => e.runId === runId && e.actor === agentId)
      .slice(-4)
      .map((e) => e.summary);

    const lines: string[] = [];
    if (running) {
      lines.push(`我正在做「${running.title}」`);
    } else {
      const pending = mine.filter((t) => t.status === "pending" || t.status === "ready");
      const done = mine.filter((t) => t.status === "completed");
      if (pending.length) lines.push(`排队中：${pending.map((t) => `「${t.title}」`).join("、")}`);
      else if (done.length) lines.push(`我手头的任务都完成了（${done.length} 项）`);
      else lines.push("我当前没有分到任务");
    }
    if (recent.length) lines.push(`最近动作：${recent.join("；")}`);
    return lines.join("\n");
  }

  /** Add an agent to a live run's roster (chat "拉他一起干活"). Refuses if the agent is busy in
   *  ANOTHER active run (Q9: one active frame per agent), so we never yank it across teams. */
  private async joinMember(runId: string, agentId: string, role: string): Promise<void> {
    const run = this.orchestrator.getRun(runId);
    if (run.team.members.some((m) => m.agentId === agentId)) return; // already aboard
    this.assertAgentFree(agentId, runId);
    const updated = this.orchestrator.addMember(runId, agentId, role);
    await this.store.saveRun(updated);
    this.emit(runId, "member_joined", `@${agentId.split("@")[0]} 加入了团队`, { actor: agentId, kind: "lifecycle" });
  }

  /** Append a task to a live run and make sure the scheduler will run it (waking or restarting
   *  the ready-loop as needed). This is the only path that grows an in-flight workflow. */
  private async injectTask(runId: string, task: WorkflowTask): Promise<void> {
    const updated = this.orchestrator.injectTask(runId, task);
    await this.store.saveRun(updated);
    this.emit(runId, "task_injected", `新增任务「${task.title}」派给 @${task.assigneeAgentId.split("@")[0]}`, {
      taskId: task.id,
      actor: task.assigneeAgentId,
      kind: "lifecycle",
    });
    this.ensureScheduling(runId);
  }

  /** Ensure the injected task gets executed. If the run is already running, either wake the live
   *  ready-loop (it re-scans) or start a fresh one; if paused, resume; if terminal, reopen +
   *  resume so the newcomer's work actually runs. Draft/planning/awaiting stay queued until the
   *  user starts the run themselves. */
  private ensureScheduling(runId: string): void {
    const status = this.orchestrator.getRun(runId).status;
    if (status === "running") {
      if (this.runControllers.has(runId)) this.schedulingWake.add(runId);
      else void this.runReadyTasks(runId);
    } else if (status === "paused") {
      void this.start(runId);
    } else if (status === "completed" || status === "failed" || status === "cancelled") {
      void this.continueRun(runId);
    }
  }

  /** Assemble the runtime, restoring any persisted Team Runs from disk. */
  static async create(options: OrchestrationRuntimeOptions): Promise<OrchestrationRuntime> {
    const store = new OrchestratorStore(options.root);
    const orchestrator = new Orchestrator(await store.loadRuns());
    const teams = new TeamStore(options.root);
    const agents = new AgentStore(options.root);
    const astraeaExecutor = new AstraeaExecutor({ rootDir: options.root, astraeaDir: options.astraeaDir ?? "" });
    const executor =
      options.executor ??
      new DispatchingExecutor(agents, {
        astraea: astraeaExecutor,
        "claude-code": new ClaudeCodeExecutor({ rootDir: options.root }),
        codex: new CodexExecutor({ rootDir: options.root }),
      });
    const runner = new TaskRunner(orchestrator, teams, { checkpoint: store });
    const planner = options.llm ? new Planner(options.llm) : null;
    const plannerFactory = options.plannerFactory ?? createPlannerLLM;
    const astraeaEnvPath = options.astraeaEnvPath ?? join(homedir(), ".astraea", ".env");
    const commands = options.commandRunner ?? new LocalCommandRunner();
    const chat = new ChatStore(options.chatDbPath ?? join(options.root, "chat.db"));
    return new OrchestrationRuntime(orchestrator, store, runner, executor, planner, agents, plannerFactory, astraeaEnvPath, commands, options.root, teams, chat);
  }

  /** Confirm a proposed candidate (Q8). If it copies an existing agent, create the new
   *  role instance first (Q10: config inherited, memory snapshot, no key copy). */
  async confirmProposedMember(runId: string, tentativeId: string, name?: string): Promise<TeamRun> {
    const run = this.orchestrator.getRun(runId);
    const proposed = (run.proposedMembers ?? []).find((p) => p.tentativeId === tentativeId);
    if (!proposed) throw new Error(`unknown proposed member: ${tentativeId}`);
    let resolvedAgentId = tentativeId;
    if (proposed.createFromAgentId) {
      const copy = await this.agents.copyAgent(proposed.createFromAgentId, name ?? proposed.name);
      resolvedAgentId = copy.id;
    }
    this.assertAgentFree(resolvedAgentId, runId); // Q9: one active frame per agent
    const updated = this.orchestrator.confirmProposedMember(runId, tentativeId, resolvedAgentId, proposed.role);
    await this.store.saveRun(updated);
    this.emit(runId, "member_confirmed", `Confirmed ${resolvedAgentId.split("@")[0]} as ${proposed.role}`);
    return updated;
  }

  async rejectProposedMember(runId: string, tentativeId: string): Promise<TeamRun> {
    const updated = this.orchestrator.rejectProposedMember(runId, tentativeId);
    await this.store.saveRun(updated);
    this.emit(runId, "member_rejected", "Rejected a proposed member");
    return updated;
  }

  /** Q9: an agent may belong to only one active (non-terminal) team at a time. */
  private assertAgentFree(agentId: string, exceptRunId: string): void {
    const terminal = new Set<TeamRunStatus>(["completed", "failed", "cancelled"]);
    for (const r of this.orchestrator.snapshot()) {
      if (r.id === exceptRunId || terminal.has(r.status)) continue;
      if (r.team.members.some((m) => m.agentId === agentId)) {
        throw new Error(`agent ${agentId} is already in an active team; move or copy it instead`);
      }
    }
  }

  // Resolve the LLM that powers planning (and, for Scrum, the in-run "meetings"). Priority:
  // (1) the request's creds (the lead agent's own key), (2) an injected default LLM, (3) the
  // global astraea .env — so planning works out-of-the-box for an astraea-only user.
  private resolveLLM(creds?: PlannerCredentials): LLMClient | null {
    if (creds) return this.plannerFactory(creds);
    if (this.planner) return this.planner.llm;
    const envCreds = readAstraeaEnvCredentials(this.astraeaEnvPath);
    return envCreds ? this.plannerFactory(envCreds) : null;
  }

  // A compact SOUL + EXPERIENCE blurb for role assignment. Empty when the agent has no docs.
  private async agentProfile(id: string): Promise<string> {
    const [soul, exp] = await Promise.all([this.agents.readDoc(id, "soul"), this.agents.readDoc(id, "experience")]);
    const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
    const parts = [clip(soul, 240) && `SOUL: ${clip(soul, 240)}`, clip(exp, 240) && `EXPERIENCE: ${clip(exp, 240)}`].filter(Boolean);
    return parts.join(" | ");
  }

  /** Auto-plan: objective + available agents → proposed Team + Workflow (DAG) OR Scrum plan. */
  async proposeRun(input: {
    objective: string;
    agents: AvailableAgent[];
    constraints?: PlanConstraints;
    mode?: CollaborationMode;
    planner?: PlannerCredentials; // the lead agent's provider/model/key (preferred)
    workspaceDir?: string; // existing folder to use instead of the default team workspace
  }): Promise<TeamRun> {
    const llm = this.resolveLLM(input.planner);
    if (!llm) {
      throw new Error(
        "planner not configured: no LLM available. Add an API key to the lead agent, or set a provider in ~/.astraea/.env (its provider/model powers planning).",
      );
    }

    // Enrich each agent with a SOUL+EXPERIENCE profile so role assignment fits identity.
    const enrichedAgents = await Promise.all(input.agents.map(async (a) => ({ ...a, profile: await this.agentProfile(a.id) })));
    const enriched = { ...input, agents: enrichedAgents };

    let runInput: CreateTeamRunInput;
    if (input.mode === "scrum") {
      const proposal = await proposeScrum(llm, enriched);
      runInput = scrumToRunInput(proposal, input.objective, input.constraints);
    } else {
      // Structure-first: the Planner picks a pattern + lays out the graph within its template,
      // then a review pass (structural validation + semantic critique) revises it ONCE if the
      // graph is broken or doesn't match the chosen pattern (doc: orchestrator-structure).
      const planner = new Planner(llm);
      let proposal = normalizeProposal(await planner.propose(enriched), enrichedAgents);
      let candidate = proposalToRunInput(proposal, input.constraints);
      const structural = validateWorkflow(candidate as unknown as TeamRun);
      const review = await planner.critique(enriched, proposal);
      const issues = [...structural, ...(review.ok ? [] : [review.issues])].filter(Boolean);
      if (issues.length) {
        try {
          proposal = normalizeProposal(await planner.revise(enriched, proposal, issues.join("; ")), enrichedAgents);
          candidate = proposalToRunInput(proposal, input.constraints);
        } catch {
          /* keep the original proposal if the revise pass fails */
        }
      }
      runInput = candidate;
    }
    if (input.workspaceDir) runInput.workspaceDir = input.workspaceDir;
    const run = this.orchestrator.createRun(runInput);
    // Keep the LLM around for the run's lifetime (Scrum needs it during execution).
    this.scrumLLMs.set(run.id, llm);
    await this.store.saveRun(run);
    const structureNote = input.mode !== "scrum" && runInput.pattern ? `（编排结构：${runInput.pattern}）` : "";
    this.emit(run.id, "team_created", `Proposed ${input.mode === "scrum" ? "Scrum" : "team"} "${run.team.name}"${structureNote} for: ${input.objective}`);
    await this.persistTransition(run.id, "planning");
    this.emit(run.id, "planning_started", input.mode === "scrum" ? "Backlog & sprints ready for review" : "Proposed workflow ready for review");
    return this.orchestrator.getRun(run.id);
  }

  getRun(runId: string): TeamRun {
    return this.orchestrator.getRun(runId);
  }

  snapshot(): TeamRun[] {
    return this.orchestrator.snapshot();
  }

  async createRun(input: CreateTeamRunInput): Promise<TeamRun> {
    const run = this.orchestrator.createRun(input);
    await this.store.saveRun(run);
    this.emit(run.id, "team_created", `Team "${run.team.name}" created`);
    return run;
  }

  async plan(runId: string): Promise<TeamRun> {
    const run = await this.persistTransition(runId, "planning");
    this.emit(runId, "planning_started", "Planning started");
    return run;
  }

  /** Controller check: deterministic DAG validation must pass before approval. */
  async requestApproval(runId: string): Promise<TeamRun> {
    const current = this.orchestrator.getRun(runId);
    if ((current.proposedMembers ?? []).length > 0) {
      throw new Error("confirm or reject the proposed members before approval");
    }
    // Scrum runs carry an empty workflow and NO backlog yet (the Planner builds it live after
    // Start). Validate the roster has the three Scrum roles instead of the DAG.
    if (current.mode === "scrum") {
      const roles = new Set(current.team.members.map((m) => m.role));
      if (!roles.has("planner") || !roles.has("generator") || !roles.has("evaluator")) {
        throw new Error("scrum team needs a planner, a generator and an evaluator");
      }
    } else {
      const errors = validateWorkflow(current);
      if (errors.length > 0) {
        throw new Error(`invalid workflow: ${errors.join("; ")}`);
      }
    }
    // Idempotent: re-approving an already-approved run (e.g. retrying Start after a slot
    // conflict) is a no-op, not an illegal awaiting_approval -> awaiting_approval transition.
    if (current.status === "awaiting_approval") return current;
    const run = await this.persistTransition(runId, "awaiting_approval");
    this.emit(runId, "workflow_approved", "Workflow validated, awaiting start");
    return run;
  }

  /** Approve → run: go Running and drive the DAG (workflow) or the Sprint loop (scrum). */
  async start(runId: string): Promise<TeamRun> {
    await this.persistTransition(runId, "running");
    this.emit(runId, "team_started", "Team started");
    if (this.orchestrator.getRun(runId).mode === "scrum") {
      await this.runScrum(runId);
    } else {
      await this.runReadyTasks(runId);
    }
    return this.orchestrator.getRun(runId);
  }

  /** Resume/continue a run that already stopped — the "点击历史任务继续" path. A `paused` run
   *  just starts again; a TERMINAL run (cancelled/failed/completed) is first re-opened (its
   *  unfinished tasks reset to pending, completed ones kept) so the same team picks the SAME
   *  workflow / scrum back up on top of the work already done. Then it drives to completion like
   *  start(). Reuse it for every history-panel "继续" action regardless of prior status. */
  async continueRun(runId: string): Promise<TeamRun> {
    const current = this.orchestrator.getRun(runId);
    const terminal = current.status === "completed" || current.status === "failed" || current.status === "cancelled";
    if (terminal) {
      const reopened = this.orchestrator.reopen(runId);
      await this.store.saveRun(reopened);
      this.emit(runId, "team_resumed", "在既有进度上继续任务", { kind: "lifecycle" });
    }
    return this.start(runId);
  }

  /** Resolve the workspace a run wrote into. A run may point at an explicit folder; otherwise it
   *  uses the shared per-team workspace under the managed root. */
  private workspaceDirOf(run: TeamRun): string {
    return run.workspaceDir ?? join(this.root, "teams", safeName(run.team.id), "workspace");
  }

  /** True only for paths that live INSIDE the managed root (…/.my-cosmos). Guards the purge so we
   *  never rm -rf a user's own project folder they pointed a run at, or anything outside our tree. */
  private isManagedPath(path: string): boolean {
    const rel = relative(resolve(this.root), resolve(path));
    return rel !== "" && !rel.startsWith("..") && !resolve(path).endsWith(resolve(this.root));
  }

  /** The exact folder a run wrote into, plus whether it's inside the managed root (so purge is
   *  allowed) and whether it currently exists. The UI shows this path in the delete dialog so the
   *  user can verify EXACTLY what "彻底清空文件夹" will rm -rf before confirming. */
  workspaceInfo(runId: string): { workspaceDir: string; managed: boolean; exists: boolean } {
    const run = this.orchestrator.getRun(runId);
    const workspaceDir = this.workspaceDirOf(run);
    return { workspaceDir, managed: this.isManagedPath(workspaceDir), exists: existsSync(workspaceDir) };
  }

  /** Permanently delete a run: drop its record (memory + disk JSON) and, when `purgeWorkspace` is
   *  set, rm -rf its workspace files to actually free the disk. Purge is refused for paths outside
   *  the managed root (a user's own directory) — those are only unlinked from the record, never
   *  deleted. Refuses to delete a run that still holds the execution slot (stop it first). */
  async deleteRun(runId: string, purgeWorkspace = false): Promise<{ workspacePurged: boolean; workspaceDir: string }> {
    const run = this.orchestrator.getRun(runId); // throws if unknown
    const workspaceDir = this.workspaceDirOf(run);
    this.orchestrator.removeRun(runId); // throws if it holds the active slot
    await this.store.deleteRun(run.team.id, runId);
    this.scrumLLMs.delete(runId);
    let workspacePurged = false;
    if (purgeWorkspace && this.isManagedPath(workspaceDir)) {
      await rm(workspaceDir, { recursive: true, force: true });
      workspacePurged = true;
    }
    return { workspacePurged, workspaceDir };
  }

  private async runScrum(runId: string): Promise<void> {
    const llm = this.scrumLLMs.get(runId) ?? this.resolveLLM();
    if (!llm) {
      await this.persistTransition(runId, "paused");
      this.emit(runId, "team_paused", "Scrum 无法执行：缺少 LLM（给 lead agent 配 key 或设 ~/.astraea/.env）", { kind: "lifecycle" });
      return;
    }
    const controller = new AbortController();
    this.runControllers.set(runId, controller);
    const run0 = this.orchestrator.getRun(runId);
    const workspaceDir =
      run0.workspaceDir ?? join(this.root, "teams", safeName(run0.team.id), "workspace");
    const deps: ScrumDeps = {
      runId,
      llm,
      executor: this.executor,
      commands: this.commands,
      workspaceDir,
      signal: controller.signal,
      getRun: () => this.orchestrator.getRun(runId),
      patchScrum: async (scrum: ScrumState) => {
        const updated = this.orchestrator.patchScrum(runId, scrum);
        await this.store.saveRun(updated);
      },
      emit: (type, summary, extra) => this.emit(runId, type, summary, extra as never),
      isRunning: () => this.orchestrator.getRun(runId).status === "running",
      onComplete: async () => {
        await this.persistTransition(runId, "completed");
        this.emit(runId, "team_completed", "Scrum 全部 sprint 通过验收");
        await this.reduceTeamMemory(this.orchestrator.getRun(runId));
        await this.distillExperiences(this.orchestrator.getRun(runId));
      },
      onBlocked: async (reason: string) => {
        await this.persistTransition(runId, "paused");
        this.emit(runId, "scrum_blocked", `⚠ ${reason}`, { kind: "lifecycle" });
      },
    };
    try {
      await runScrumLoop(deps);
    } finally {
      if (this.runControllers.get(runId) === controller) this.runControllers.delete(runId);
    }
  }

  async pause(runId: string): Promise<TeamRun> {
    // Interrupt the in-flight agent (SIGTERM via the run controller); its task reverts to
    // pending so a later resume (start) re-runs it. Then flip the run to paused.
    this.runControllers.get(runId)?.abort();
    const run = await this.persistTransition(runId, "paused");
    this.emit(runId, "team_paused", "Team paused");
    return run;
  }

  /** Cancel a run (any non-terminal state) → terminal, which releases the execution slot. */
  async cancel(runId: string): Promise<TeamRun> {
    this.runControllers.get(runId)?.abort();
    const run = await this.persistTransition(runId, "cancelled");
    this.emit(runId, "team_cancelled", "Team cancelled", { kind: "lifecycle" });
    return run;
  }

  /** Edit the workflow DAG (assignees / dependencies / add / remove) — not while running. */
  async updateWorkflow(runId: string, tasks: TeamRun["workflow"]["tasks"]): Promise<TeamRun> {
    const run = this.orchestrator.updateWorkflow(runId, tasks);
    await this.store.saveRun(run);
    this.emit(runId, "workflow_edited", `Workflow edited (v${run.workflow.version})`);
    return run;
  }

  private async runReadyTasks(runId: string): Promise<void> {
    // One abort controller for this scheduling pass; pause()/cancel() abort it to interrupt
    // the in-flight agent. A resume (start) makes a fresh one.
    const controller = new AbortController();
    this.runControllers.set(runId, controller);
    try {
      await this.runReadyTasksLoop(runId, controller.signal);
    } catch (err) {
      if (err instanceof TaskAborted) return; // paused/cancelled mid-flight — stop cleanly
      throw err;
    } finally {
      if (this.runControllers.get(runId) === controller) this.runControllers.delete(runId);
    }
    // A chat-injected task that landed during this loop's completion tick (after we stopped
    // scanning, while ensureScheduling saw a live controller) would be stranded — pick it up now.
    if (this.schedulingWake.delete(runId)) this.ensureScheduling(runId);
  }

  private async runReadyTasksLoop(runId: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      if (this.orchestrator.getRun(runId).status !== "running") return;
      const ready = this.orchestrator.getReadyTasks(runId);
      if (ready.length === 0) {
        // A chat-injected task may have arrived mid-flight — re-scan once before exiting.
        if (this.schedulingWake.delete(runId)) continue;
        break;
      }
      for (const task of ready) {
        if (this.orchestrator.getRun(runId).status !== "running") return;
        const actor = task.assigneeAgentId;
        const who = `@${actor.split("@")[0]}`;
        // "started" collaboration event — every step is initiated by an agent.
        this.emit(runId, "started", `${who} 开始「${task.title}」`, { taskId: task.id, actor, kind: "started" });

        const done = await this.runner.runTask(runId, task.id, this.executor, signal);
        const summary = done.result?.summary ?? `${task.title} 完成`;
        const artifacts = done.result?.artifactPaths ?? [];

        // Route the handoff by DAG: downstream tasks' assignees (excluding self). The agent
        // authored `summary`; the Orchestrator appends the routing (@X 完成… 移交给 @Y).
        const run = this.orchestrator.getRun(runId);
        const recipients = [
          ...new Set(
            run.workflow.tasks
              .filter((t) => t.dependsOn.includes(task.id))
              .map((t) => t.assigneeAgentId)
              .filter((a) => a !== actor),
          ),
        ];
        if (recipients.length > 0) {
          const names = recipients.map((r) => `@${r.split("@")[0]}`).join("、");
          this.emit(runId, "handoff", `${who} ${summary}，移交给 ${names}`, {
            taskId: task.id, actor, target: recipients[0], kind: "handoff",
          });
        } else {
          const artifactText = artifacts.length ? `，产出最终产物 ${artifacts.join(", ")}` : "";
          this.emit(runId, "done", `${who} ${summary}${artifactText}`, { taskId: task.id, actor, kind: "done" });
        }
      }
    }
    if (this.orchestrator.isWorkflowComplete(runId)) {
      await this.persistTransition(runId, "completed");
      this.emit(runId, "team_completed", "Workflow completed");
      await this.reduceTeamMemory(this.orchestrator.getRun(runId));
      await this.distillExperiences(this.orchestrator.getRun(runId));
    }
  }

  /** Team-memory reduce (doc: memory-design 团队记忆收口). Runs once when a team finishes and
   *  distils durable team memory under teams/{teamId}/memory (keyed by the persistent team id
   *  via the MCP route). The MODE is derived from the team shape:
   *   • centralized  — a team WITH a lead: the lead doubles as memory curator and writes it
   *     (reuses the existing team `remember` MCP tool through one lead invocation).
   *   • decentralized — a LEADERLESS team: elect/rotate a curator who reduces. NOT YET wired.
   *  Best-effort: a failure here never affects the (already completed) run. */
  private async reduceTeamMemory(run: TeamRun): Promise<void> {
    const lead = run.team.leadAgentId;
    if (!lead) {
      // TODO(decentralized reduce): no lead → elect/rotate a curator and reduce via a team
      // decision strategy (FA/SA/CR), per memory-design. Phased — not implemented this round.
      this.emit(run.id, "team_memory_skipped", "去中心化团队记忆归约暂未接入（无 lead）", { kind: "lifecycle" });
      return;
    }
    try {
      const task: WorkflowTask = {
        id: "__team_memory_reduce",
        title: "沉淀团队记忆",
        instructions:
          `本次团队任务已完成，目标是：「${run.objective}」。作为 team lead 兼记忆管家，请回顾整个协作过程，` +
          `用 team 记忆工具（team_remember）沉淀 1-3 条对这支小队将来复用有价值的持久记忆：` +
          `例如有效的分工/流程、关键决策与取舍、可复用的事实或产物位置。每条给出简短 name、合适的 type、` +
          `5-10 词 summary 和具体 body。已存在的同名记忆请更新而非重复新建。`,
        assigneeAgentId: lead,
        dependsOn: [],
        decision: "fa",
        status: "pending",
      };
      await this.executor.execute({ run, task, attempt: 1, signal: new AbortController().signal });
      this.emit(run.id, "team_memory_reduced", `@${lead.split("@")[0]} 沉淀了团队记忆`, {
        actor: lead,
        kind: "lifecycle",
      });
    } catch (err) {
      this.emit(run.id, "team_memory_failed", `团队记忆沉淀失败：${err instanceof Error ? err.message : String(err)}`, {
        kind: "lifecycle",
      });
    }
  }

  /**
   * After a run finishes, each member who did real work silently distils their EXPERIENCE.md
   * (Doc §F). CRITICAL: only transferable lessons — mistakes + what verification taught, lessons
   * collaborating with a specific teammate, user-feedback preferences — NEVER project facts (those
   * are useless to a future project). Entry header: `{ProjectName} - {TeamName} - {RoleName} - {Time}`.
   * Best-effort; a failure here never affects the already-completed run.
   */
  private async distillExperiences(run: TeamRun): Promise<void> {
    // Reuse the LLM this run already used (planner / scrum). We deliberately do NOT fall back to the
    // global astraea .env here — distillation is best-effort and must never fire a surprise network
    // call (e.g. in tests) after the run is already done.
    const llm = this.scrumLLMs.get(run.id) ?? this.planner?.llm ?? null;
    if (!llm) return; // no model → skip silently (never blocks completion)

    const projectName = basename(this.workspaceDirOf(run)) || clip(run.objective, 24) || "project";
    const teamName = run.team.name;
    const when = new Date().toLocaleString("zh-CN", { hour12: false }).replace(/\//g, "-");

    // Members who owned ≥1 completed real task (skip the __team_memory_reduce meta task).
    const done = run.workflow.tasks.filter((t) => t.status === "completed" && !t.id.startsWith("__"));
    const workers = [...new Set(done.map((t) => t.assigneeAgentId))];
    let wrote = 0;

    for (const agentId of workers) {
      const role = run.team.members.find((m) => m.agentId === agentId)?.role || "member";
      const mine = done.filter((t) => t.assigneeAgentId === agentId);
      const teammates = run.team.members
        .filter((m) => m.agentId !== agentId)
        .map((m) => `@${m.agentId.split("@")[0]}(${m.role})`)
        .join("、");
      const worklog = mine
        .map((t) => {
          const err = t.lastError ? `；曾出错：${clip(t.lastError.message, 80)}` : "";
          const res = t.result ? `；结果：${clip(t.result.summary, 100)}` : "";
          const retries = (t.attempts ?? 1) > 1 ? `；重试${(t.attempts ?? 1) - 1}次` : "";
          return `- 「${t.title}」${retries}${err}${res}`;
        })
        .join("\n");

      const system =
        `你是「${agentId.split("@")[0]}」，刚在团队「${teamName}」以「${role}」的角色完成了工作。` +
        `请把这次协作中【只有亲历才知道、无法从项目本身推导】的经验蒸馏成 2-4 条要点，供你以后在别的项目里复用。\n` +
        `只写三类可迁移经验：①踩过的坑 + 验证/调试过程带来的认知；②与特定队友（${teammates || "无"}）协作的教训；` +
        `③从用户交流中得到的偏好/反馈。\n` +
        `【严格禁止】写入任何与本项目相关的具体事实（代码结构、业务数据、结论、文件路径、产物内容）——那些对以后没用。` +
        `每条一行、以「- 」开头、简洁。不要输出标题或多余解释。`;
      const prompt = `本次目标（仅作背景，不要写进经验）：${clip(run.objective, 120)}\n你做的任务：\n${worklog}\n\n你的经验要点：`;

      try {
        const bullets = (await llm.complete({ system, prompt })).trim();
        if (!bullets) continue;
        const entry = `## ${projectName} - ${teamName} - ${role} - ${when}\n${bullets}`;
        await this.agents.appendDoc(agentId, "experience", entry);
        wrote++;
      } catch {
        /* one member's distillation failing shouldn't block the others */
      }
    }

    if (wrote > 0) {
      this.chat.append({
        teamId: run.team.id,
        runId: run.id,
        author: "system",
        body: `📓 ${wrote} 名成员已沉淀本次协作经验到各自的 EXPERIENCE.md`,
        kind: "system",
      });
    }
  }

  private async persistTransition(runId: string, status: TeamRunStatus): Promise<TeamRun> {
    const run = this.orchestrator.transition(runId, status);
    await this.store.saveRun(run);
    return run;
  }
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Build a chat-dispatched workflow task. The title is a short handle derived from the
 *  instruction; the full instruction is what the agent actually receives. */
function buildChatTask(instructions: string, assigneeAgentId: string, dependsOn: string[]): WorkflowTask {
  return {
    id: `chat-${randomUUID().slice(0, 8)}`,
    title: clip(instructions, 24) || "临时任务",
    instructions,
    assigneeAgentId,
    dependsOn,
    decision: "fa",
    status: "pending",
  };
}
