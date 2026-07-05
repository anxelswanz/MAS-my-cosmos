// Chat-room intent router — turns a human chat line ("@researcher 去查一下 X，然后交接给 @writer")
// into concrete Orchestrator actions, given a snapshot of the run. Pure & synchronous so it is
// trivially unit-testable; the runtime executes whatever actions come back.
//
// The routing is rule-based (keyword fast-path) on purpose: zero latency, no API key needed, and
// it degrades gracefully. The `RunView` it consumes is small enough that an LLM router could be
// slotted in later behind the same ChatAction[] contract without touching the runtime.
import type { ChatMention } from "./chat-store.ts";

export interface RouterTask {
  id: string;
  assigneeAgentId: string;
  status: string;
  completedAt?: number;
}

export interface RunView {
  memberAgentIds: Set<string>;
  tasks: RouterTask[];
}

export interface ChatInput {
  body: string;
  mentions: ChatMention[];
}

// The actions the runtime knows how to perform. `name` is the display name; `agentId` the target.
export type ChatAction =
  // Drop a message into a busy agent's inbox (he reads it next time he checks).
  | { type: "message"; agentId: string; name: string; text: string }
  // Post an auto-reply with the agent's live status (current task + recent activity).
  | { type: "status"; agentId: string; name: string }
  // Add the (idle) agent to the run and give him a task that assists the currently running one.
  | { type: "join"; agentId: string; name: string; instructions: string; assistTaskId?: string }
  // Add the (idle) agent to the run and give him a fresh independent task.
  | { type: "new_task"; agentId: string; name: string; instructions: string }
  // Give the agent a task that consumes an upstream task's output (the handoff).
  | { type: "handoff"; agentId: string; name: string; instructions: string; dependsOnTaskId?: string };

const HANDOFF = /交接|转交|转给|移交|接力|发给|发送给|交给|hand\s?off|handover/i;
const JOIN = /加入|一起|协助|帮忙|搭把手|参与|\bhelp\b|\bjoin\b/i;

// Connective words that glue a chain together ("然后发给", "再交给" …) — trimmed off each step so
// the instruction reads as a clean task, not "…然后发给".
const CONNECTOR_TRIM = /^(然后|接着|之后|再|并|then|and)\s*|(\s*(然后|接着|之后|再|发给|发送给|交给|转给|转发给|给|发|并|then|and))+\s*$/gi;

export interface ChainStep {
  agentId: string;
  name: string;
  instructions: string;
}

/**
 * Turn "@A do-X 然后发给 @B do-Y" into an ordered task CHAIN: the text right after each @mention
 * (up to the next mention) becomes that agent's step, and steps depend on the previous one. This is
 * what makes agents actually collaborate — A produces, the runtime hands the result to B, B consumes
 * it. Positional (not keyword) so it handles "@A X @B Y" and "@A X 然后发给 @B Y" alike.
 */
export function planChainFromMentions(input: ChatInput): ChainStep[] {
  const ms = input.mentions.filter((m) => m.agentId);
  if (ms.length === 0) return [];
  const body = input.body;
  const positions = ms
    .map((m) => {
      const at = body.indexOf(`@${m.name}`);
      return { m, start: at, end: at + m.name.length + 1 };
    })
    .filter((p) => p.start >= 0)
    .sort((a, b) => a.start - b.start);
  if (positions.length === 0) return [];

  const steps: ChainStep[] = [];
  for (let i = 0; i < positions.length; i++) {
    const to = i + 1 < positions.length ? positions[i + 1].start : body.length;
    let text = body.slice(positions[i].end, to).replace(/@[A-Za-z0-9_-]+/g, "").replace(/\s+/g, " ").trim();
    let prev: string;
    do {
      prev = text;
      text = text.replace(CONNECTOR_TRIM, "").trim();
    } while (text !== prev);
    steps.push({ agentId: positions[i].m.agentId, name: positions[i].m.name, instructions: text });
  }
  return steps;
}

/**
 * Cluster agent ids into collaboration groups by undirected canvas edges (`links`). Agents the
 * user connected on the board share a group → one shared task; anyone untouched by a link is a
 * singleton → their own task. Groups follow first-appearance order in `ids`; links that touch an
 * id not in `ids` are ignored (you can only group agents you actually @mentioned).
 */
export function groupByLinks(ids: string[], links: [string, string][]): string[][] {
  const unique = ids.filter((id, i) => ids.indexOf(id) === i);
  const parent = new Map<string, string>(unique.map((id) => [id, id]));
  const find = (x: string): string => {
    const p = parent.get(x)!;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  for (const [a, b] of links) {
    if (!parent.has(a) || !parent.has(b)) continue; // link references a non-mentioned agent
    parent.set(find(a), find(b));
  }
  const byRoot = new Map<string, string[]>();
  for (const id of unique) {
    const root = find(id);
    const bucket = byRoot.get(root);
    if (bucket) bucket.push(id);
    else byRoot.set(root, [id]);
  }
  return [...byRoot.values()];
}

/** Strip "@name" tokens from the body so the remainder reads as the task instruction. */
export function stripMentions(body: string, mentions: ChatMention[]): string {
  let text = body;
  for (const m of mentions) {
    text = text.replace(new RegExp(`@${escapeRegExp(m.name)}`, "g"), "");
  }
  return text.replace(/\s+/g, " ").trim();
}

/** Is this agent busy right now? — i.e. it owns a task that is currently running. */
function isBusy(run: RunView, agentId: string): boolean {
  return run.tasks.some((t) => t.assigneeAgentId === agentId && t.status === "running");
}

/** Pick the upstream task a handoff should depend on: prefer a running/most-recent task owned by
 *  ANOTHER mentioned agent ("@A ... 交接给 @B"), else the most recently completed task overall. */
function handoffSource(run: RunView, targetAgentId: string, mentions: ChatMention[]): string | undefined {
  const otherIds = mentions.map((m) => m.agentId).filter((id) => id && id !== targetAgentId);
  const byAgent = run.tasks
    .filter((t) => otherIds.includes(t.assigneeAgentId))
    .sort(rankRecency);
  if (byAgent[0]) return byAgent[0].id;
  const completed = run.tasks.filter((t) => t.status === "completed").sort(rankRecency);
  if (completed[0]) return completed[0].id;
  const running = run.tasks.filter((t) => t.status === "running").sort(rankRecency);
  return running[0]?.id;
}

// Running first, then most-recently-completed, so "the last thing that happened" wins as source.
function rankRecency(a: RouterTask, b: RouterTask): number {
  const w = (t: RouterTask) => (t.status === "running" ? Number.MAX_SAFE_INTEGER : t.completedAt ?? 0);
  return w(b) - w(a);
}

/**
 * Route a chat line to actions. Contract:
 *  • @busy agent  → the message is queued to his inbox AND we post his live status back.
 *  • handoff kw + mention → give the (last) mention a task depending on the upstream work.
 *  • @idle agent + join kw + a running task → assist the current task.
 *  • @idle agent otherwise → a fresh independent task.
 *  Mentions with no resolved agentId (free-typed, not on the roster) are ignored for actions.
 */
export function routeChat(input: ChatInput, run: RunView): ChatAction[] {
  const mentions = input.mentions.filter((m) => m.agentId);
  if (mentions.length === 0) return [];
  const instructions = stripMentions(input.body, input.mentions);

  // Handoff: recipient is the LAST mention (natural "@A 交接给 @B" order).
  if (HANDOFF.test(input.body)) {
    const target = mentions[mentions.length - 1];
    return [
      {
        type: "handoff",
        agentId: target.agentId,
        name: target.name,
        instructions: instructions || `接手上一环节的产出继续推进`,
        dependsOnTaskId: handoffSource(run, target.agentId, mentions),
      },
    ];
  }

  // Otherwise act on the primary (first) mention.
  const primary = mentions[0];
  if (isBusy(run, primary.agentId)) {
    const actions: ChatAction[] = [{ type: "status", agentId: primary.agentId, name: primary.name }];
    if (instructions) {
      actions.unshift({ type: "message", agentId: primary.agentId, name: primary.name, text: instructions });
    }
    return actions;
  }

  // Idle agent → join the current task, or start a fresh one.
  const runningTask = run.tasks.find((t) => t.status === "running");
  if (JOIN.test(input.body) && runningTask) {
    return [
      {
        type: "join",
        agentId: primary.agentId,
        name: primary.name,
        instructions: instructions || `协助推进当前正在进行的任务`,
        assistTaskId: runningTask.id,
      },
    ];
  }
  return [
    {
      type: "new_task",
      agentId: primary.agentId,
      name: primary.name,
      instructions: instructions || `开始一项新任务`,
    },
  ];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
