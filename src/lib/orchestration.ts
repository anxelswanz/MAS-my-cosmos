// Frontend client for the Orchestrator control API. The token + port live in
// ~/.my-cosmos/control.json (written by the sidecar); a Tauri command hands them to us.
// All Team Runs go through here — there is no per-agent execution path in the UI.
import { invoke } from "@tauri-apps/api/core";

export type TeamRunStatus =
  | "draft" | "planning" | "awaiting_approval" | "running"
  | "paused" | "completed" | "failed" | "cancelled";

export type TaskRunStatus =
  | "pending" | "ready" | "running" | "waiting" | "paused" | "completed" | "failed" | "cancelled";

export type DecisionStrategy = "fa" | "sa" | "cr" | "cd";

// Human-readable decision-strategy names (doc 03). Users can't read the abbreviations.
export const DECISION_LABELS: Record<DecisionStrategy, string> = {
  fa: "最终裁决（Lead 拍板）",
  sa: "统计聚合（多方案投票）",
  cr: "协作精炼（多轮打磨）",
  cd: "竞争辩论（对立辩论）",
};

export interface WorkflowTask {
  id: string;
  title: string;
  instructions: string;
  assigneeAgentId: string;
  dependsOn: string[];
  decision: DecisionStrategy;
  status: TaskRunStatus;
  attempts?: number;
  result?: { summary: string; artifactPaths: string[]; completedAt: number };
  lastError?: { kind: string; message: string; occurredAt: number };
}

export interface ProposedMember {
  tentativeId: string;
  name: string;
  role: string;
  createFromAgentId?: string;
  reason?: string;
}

export type CollaborationMode = "workflow" | "scrum";

export type OrchestrationPattern =
  | "single" | "chain" | "route" | "parallel-section" | "parallel-vote"
  | "orchestrator-workers" | "hierarchical" | "debate" | "evaluator-optimizer" | "environment-mediated";

// Human-readable labels for the chosen orchestration structure (shown in the run panel).
export const PATTERN_LABELS: Record<OrchestrationPattern, string> = {
  single: "单步",
  chain: "顺序链",
  route: "定向分派",
  "parallel-section": "并行分块",
  "parallel-vote": "并行投票",
  "orchestrator-workers": "动态编排",
  hierarchical: "分层管理",
  debate: "辩论裁决",
  "evaluator-optimizer": "生成-评审迭代",
  "environment-mediated": "黑板协作",
};

// ---- Scrum payload (mirror of team/orchestration-types.ts) --------------------------------
export type BacklogItemStatus = "todo" | "in_sprint" | "done";
export interface BacklogItem {
  id: string;
  title: string;
  priority: number;
  status: BacklogItemStatus;
  sprintId?: string;
}
export interface SprintContract {
  definitionOfDone: string;
  acceptanceCriteria: string;
  verifyCommand: string;
  agreed: boolean;
  rounds: number;
}
export type SprintStatus =
  | "pending" | "negotiating" | "building" | "evaluating" | "done" | "blocked" | "replanning";
export interface Sprint {
  id: string;
  index: number;
  name: string;
  goal: string;
  deliverables: string[];
  backlogItemIds: string[];
  assigneeGeneratorId?: string;
  contract?: SprintContract;
  status: SprintStatus;
  buildRounds?: number;
  lastVerdict?: { passed: boolean; output: string; at: number };
  feedback?: string;
}
export interface ScrumState {
  backlog: BacklogItem[];
  sprints: Sprint[];
  currentSprintId?: string;
  replans: number;
}

export interface TeamRun {
  id: string;
  team: { id: string; name: string; leadAgentId: string; members: { agentId: string; role: string }[] };
  objective: string;
  workflow: { id: string; version: number; tasks: WorkflowTask[] };
  mode?: CollaborationMode;
  pattern?: OrchestrationPattern;
  rationale?: string;
  scrum?: ScrumState;
  proposedMembers?: ProposedMember[];
  workspaceDir?: string;
  status: TeamRunStatus;
  holdsExecutionSlot?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OrchestrationEvent {
  seq: number;
  runId: string;
  type: string;
  summary: string;
  taskId?: string;
  actor?: string; // agent id that initiated this step
  target?: string; // agent id it handed off / messaged
  kind?: "started" | "handoff" | "done" | "message" | "lifecycle";
  timestamp: number;
}

export interface CreateTeamRunInput {
  team: TeamRun["team"];
  objective: string;
  workflow: TeamRun["workflow"];
}

// ---- Chat room (mirror of team/chat-store.ts) ---------------------------------------------
export type ChatKind = "user" | "agent" | "system";
export interface ChatMention {
  name: string;
  agentId: string;
}
export interface ChatMessage {
  seq: number;
  id: string;
  runId: string;
  author: string; // "you" (human), "system", or an agent name
  mentions: ChatMention[];
  body: string;
  kind: ChatKind;
  createdAt: number;
}

let cached: { base: string; token: string } | null = null;

async function config(): Promise<{ base: string; token: string }> {
  if (cached) return cached;
  const { port, token } = await invoke<{ port: number; token: string }>("control_config");
  cached = { base: `http://127.0.0.1:${port}`, token };
  return cached;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { base, token } = await config();
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `control API ${res.status}`);
  return data as T;
}

export interface AvailableAgent {
  id: string;
  name: string;
  capabilities?: string[];
  backend?: string;
  model?: string;
}

// The lead agent's provider/model/key — the Planner runs on these (no separate key).
export interface PlannerCredentials {
  provider: string;
  model?: string;
  apiKey: string;
}

export const orchestration = {
  listRuns: () => call<{ runs: TeamRun[] }>("/control/runs").then((d) => d.runs),
  /** Auto-plan a team + workflow from a goal (Planner + Controller). Returns a Draft/Planning run.
   *  `planner` carries the lead agent's credentials so planning reuses the roster, not a global key. */
  proposeRun: (
    objective: string,
    agents: AvailableAgent[],
    constraints?: Record<string, unknown>,
    planner?: PlannerCredentials,
    workspaceDir?: string,
    mode?: CollaborationMode,
  ) =>
    call<{ run: TeamRun }>("/control/plan", {
      method: "POST",
      body: JSON.stringify({ objective, agents, constraints, planner, workspaceDir, mode }),
    }).then((d) => d.run),
  getRun: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}`).then((d) => d.run),
  createRun: (input: CreateTeamRunInput) =>
    call<{ run: TeamRun }>("/control/runs", { method: "POST", body: JSON.stringify(input) }).then((d) => d.run),
  plan: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/plan`, { method: "POST" }).then((d) => d.run),
  approve: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/approve`, { method: "POST" }).then((d) => d.run),
  start: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/start`, { method: "POST" }).then((d) => d.run),
  /** Resume/continue a stopped run (paused OR terminal): re-opens if needed, keeps completed
   *  tasks, and re-runs the rest on the same workflow/scrum. Powers the history panel's 继续. */
  continueRun: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/continue`, { method: "POST" }).then((d) => d.run),
  pause: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/pause`, { method: "POST" }).then((d) => d.run),
  cancel: (id: string) => call<{ run: TeamRun }>(`/control/runs/${id}/cancel`, { method: "POST" }).then((d) => d.run),
  updateWorkflow: (id: string, tasks: WorkflowTask[]) =>
    call<{ run: TeamRun }>(`/control/runs/${id}/workflow`, {
      method: "POST",
      body: JSON.stringify({ tasks }),
    }).then((d) => d.run),
  confirmMember: (id: string, tentativeId: string, name?: string) =>
    call<{ run: TeamRun }>(`/control/runs/${id}/members/${encodeURIComponent(tentativeId)}/confirm`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }).then((d) => d.run),
  rejectMember: (id: string, tentativeId: string) =>
    call<{ run: TeamRun }>(`/control/runs/${id}/members/${encodeURIComponent(tentativeId)}/reject`, {
      method: "POST",
    }).then((d) => d.run),
  /** The exact folder a run wrote into (+ whether it's purgeable). Shown in the delete dialog so
   *  the user verifies the precise path before choosing to wipe it. */
  workspaceInfo: (id: string) =>
    call<{ workspaceDir: string; managed: boolean; exists: boolean }>(`/control/runs/${id}/workspace`),
  /** Permanently delete a run's record; `purgeWorkspace` also rm -rf's its workspace files on
   *  disk (refused server-side for paths outside the managed root). Returns what was actually
   *  purged so the UI can confirm. */
  deleteRun: (id: string, purgeWorkspace = false) =>
    call<{ deleted: boolean; workspacePurged: boolean; workspaceDir: string }>(
      `/control/runs/${id}${purgeWorkspace ? "?purgeWorkspace=1" : ""}`,
      { method: "DELETE" },
    ),
  events: (since = 0) =>
    call<{ events: OrchestrationEvent[] }>(`/control/events?since=${since}`).then((d) => d.events),
  /** Chat room transcript for a run (since=<seq>, 0 = all). */
  chatMessages: (runId: string, since = 0) =>
    call<{ messages: ChatMessage[] }>(`/control/runs/${runId}/chat?since=${since}`).then((d) => d.messages),
  /** Send a human chat line. `mentions` carry the resolved agentId per @name (the frontend knows
   *  the roster) so the backend can dispatch/hand off without guessing ids. Returns the messages
   *  the turn produced (the line + any dispatch/status replies). */
  sendChat: (runId: string, body: string, mentions: ChatMention[]) =>
    call<{ messages: ChatMessage[] }>(`/control/runs/${runId}/chat`, {
      method: "POST",
      body: JSON.stringify({ author: "you", body, mentions }),
    }).then((d) => d.messages),
  /** Bootstrap a fresh run from a bare @mention on an empty canvas — no Planner, no review. Agents
   *  wired together on the board (`links`) share one task; the rest each get their own. Returns the
   *  new run (already running) plus the seed chat lines. */
  bootstrapChat: (body: string, mentions: ChatMention[], links: [string, string][]) =>
    call<{ run: TeamRun; messages: ChatMessage[] }>(`/control/chat`, {
      method: "POST",
      body: JSON.stringify({ author: "you", body, mentions, links }),
    }),
  /** A Team's Group Chat transcript (across all its runs + run-less lines), since=<seq>. */
  teamChat: (teamId: string, since = 0) =>
    call<{ messages: ChatMessage[] }>(`/control/teams/${encodeURIComponent(teamId)}/chat?since=${since}`).then(
      (d) => d.messages,
    ),
  /** Send a line into a Team's Group Chat (works with no active run). `@all` broadcasts, `@name`
   *  targets members, no `@` goes to the Leader. An actionable @request dispatches a real task and
   *  returns its `runId` so the canvas can attach; a chat message returns `runId: null`.
   *  `forceChat` overrides a workLike classification into a chat reply (user declined the
   *  "dispatch this as a task?" confirmation — see classifyChat). */
  sendTeamChat: (team: TeamChatSnapshot, body: string, mentions: ChatMention[], forceChat?: boolean) =>
    call<{ messages: ChatMessage[]; runId: string | null }>(`/control/teams/${encodeURIComponent(team.id)}/chat`, {
      method: "POST",
      body: JSON.stringify({ team, author: "you", body, mentions, forceChat }),
    }),
  /** Preview whether a chat line would be dispatched as a task — zero side effects, meant to be
   *  called before sending so the UI can confirm with the user first. */
  classifyChat: (teamId: string, body: string, mentions: ChatMention[]) =>
    call<{ workLike: boolean; instruction: string }>(`/control/teams/${encodeURIComponent(teamId)}/chat/classify`, {
      method: "POST",
      body: JSON.stringify({ body, mentions }),
    }),
};

// The minimal Team snapshot the Group Chat needs (built on the frontend from the roster + saved
// team): who to deliver to and who the default recipient (Leader) is.
export interface TeamChatSnapshot {
  id: string;
  name: string;
  leaderId: string;
  members: { agentId: string; name: string }[];
}
