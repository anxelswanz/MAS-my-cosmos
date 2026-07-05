// Orchestrator Planner — turns a natural-language objective + the available agents
// into a structured TeamProposal (lead + members + Workflow DAG). The Planner only
// proposes; the Controller (validateWorkflow) decides. The LLM is injected so this is
// testable without a network call and swappable per provider.
import type { CreateTeamRunInput, DecisionStrategy, OrchestrationPattern, ProposedMember, WorkflowTask } from "./orchestration-types.ts";

export interface LLMClient {
  complete(input: { system: string; prompt: string }): Promise<string>;
}

export interface AvailableAgent {
  id: string; // agentName@team
  name: string;
  capabilities?: string[];
  backend?: string;
  model?: string;
  profile?: string; // SOUL + EXPERIENCE blurb, used to assign the fitting role
}

export interface PlanConstraints {
  teamId?: string;
  teamName?: string;
  requiredLeadAgentId?: string;
  requiredMemberIds?: string[];
}

export interface TeamProposal {
  objective: string;
  pattern?: OrchestrationPattern; // the structure chosen for this objective
  rationale?: string; // one line: why this structure fits
  leadAgentId: string;
  // Each member is either an existing agent (agentId) or a proposed new teammate
  // (createFromAgentId + proposedName) that requires user confirmation (Q8/HITL).
  members: Array<{
    agentId?: string;
    createFromAgentId?: string;
    proposedName?: string;
    role: string;
    reason?: string;
  }>;
  workflow: {
    version: number;
    tasks: Array<{
      id: string;
      title: string;
      instructions: string;
      assigneeAgentId: string;
      dependsOn: string[];
      decision: DecisionStrategy;
    }>;
  };
}

const SYSTEM = [
  "You are the Cosmos Orchestrator Planner. Given an objective and the available agents, FIRST",
  "choose the orchestration STRUCTURE that fits the objective, THEN lay out the task graph WITHIN",
  "that structure's template. Do not default to a generic DAG — pick the SIMPLEST structure that",
  "fits, with the FEWEST tasks. Emit `pattern` + a one-line `rationale`.",
  "",
  "Choose ONE pattern using this checklist (top match wins):",
  "- single: a single specialist can do it in one step → 1 task.",
  "- chain: cleanly decomposes into a FIXED linear sequence → tasks each dependsOn the previous.",
  "- route: it's really one job for the single best-fit specialist → 1 task to that agent.",
  "- parallel-section: INDEPENDENT subtasks that can run at once → N independent tasks + 1 final",
  "  synthesis task that dependsOn all of them.",
  "- parallel-vote: needs multiple attempts / higher confidence on the SAME question → N tasks with",
  "  the same instruction (different agents) + 1 aggregation task that dependsOn all.",
  "- orchestrator-workers: subtasks are genuinely UNPREDICTABLE and must be decomposed dynamically →",
  "  a free DAG. Use only when no simpler pattern fits.",
  "- hierarchical: large/long-horizon → a lead plans, sub-leads own sub-areas each with worker",
  "  tasks; worker tasks dependsOn their sub-lead's setup, a final task dependsOn the sub-areas.",
  "- debate: contested / reasoning-hard / comparison → alternate opposing agents across 1-3 rounds",
  "  (pro-r1 → con-r1 → pro-r2 …), then a FINAL judge task (neutral member) dependsOn all rounds.",
  "- evaluator-optimizer: there are CLEAR success criteria and iteration helps → generate → evaluate",
  "  → revise (3 tasks: build, a reviewer critiques, the builder revises dependsOn the critique).",
  "- environment-mediated: many loosely-coupled contributors sharing one workspace/state → tasks",
  "  read/write the shared workspace with few explicit dependsOn edges, ending in one consolidation.",
  "",
  "Team rules:",
  "- Prefer reusing existing agents: set members[].agentId to an available agent id.",
  "- If a needed capability is missing, propose a NEW teammate: set createFromAgentId (an existing",
  "  agent to copy) + proposedName, leave agentId empty.",
  "- An agent's NAME + profile signals its specialty — assign the role that matches (researcher →",
  "  research, writer → writing, reviewer/critic → review), and prefer it as lead for that specialty.",
  "- Every task's assigneeAgentId MUST be a FULL name@team id from Available agents (never bare), or",
  "  a proposed member's proposedName@team. dependsOn references task ids in this workflow; no cycles.",
  '- Set every task\'s decision to "fa". End multi-task structures with ONE consolidation task so the',
  "  result is a single deliverable, not scattered per-agent files.",
  "",
  "Respond with ONLY a JSON object, no prose:",
  '{"objective":string,"pattern":"single|chain|route|parallel-section|parallel-vote|orchestrator-workers|hierarchical|debate|evaluator-optimizer|environment-mediated","rationale":string,',
  '"leadAgentId":string,"members":[{"agentId":string,"role":string,"reason":string}],',
  '"workflow":{"version":1,"tasks":[{"id":string,"title":string,"instructions":string,"assigneeAgentId":string,"dependsOn":string[],"decision":"fa"}]}}',
].join("\n");

// A second-pass critique of a generated plan: does the task graph actually match the chosen
// pattern, is it minimal, does it end in one consolidation? Returns ok + concrete issues.
const CRITIQUE_SYSTEM = [
  "You are the Cosmos Plan Reviewer. Given an objective and a proposed orchestration plan, judge",
  "whether the task graph MATCHES its declared `pattern` and follows that pattern's template, is",
  "MINIMAL (no redundant tasks/fake parallelism), and ends in a single consolidation when multi-task.",
  "Do not rewrite it. Respond with ONLY JSON: {\"ok\":boolean,\"issues\":string}. ok=true if it is",
  "sound; otherwise list the concrete structural problems to fix in `issues`.",
].join("\n");

/** Extract a JSON object from arbitrary LLM text. Tolerates markdown ```json fences, prose
 *  around the JSON, and array-wrapped output ([{...}]). Falls back to scanning for the first
 *  BALANCED {...} (ignoring braces inside strings) rather than naive first-{ / last-} slicing,
 *  which breaks when the model adds trailing prose containing a stray "}". */
export function extractJson(text: string): unknown {
  // Strip a leading ```json / ``` fence and its closing ``` if present.
  let cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  // Fast path: the whole thing is valid JSON (object, or a single-object array).
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      const obj = parsed.find((v) => v && typeof v === "object" && !Array.isArray(v));
      if (obj) return obj;
    } else if (parsed && typeof parsed === "object") {
      return parsed;
    }
  } catch {
    /* fall through to balanced-brace scan */
  }

  // Balanced scan: from the first "{", find its matching "}", ignoring braces inside strings.
  const start = cleaned.indexOf("{");
  if (start < 0) {
    throw new Error(`no JSON object in planner output. Raw: ${text.slice(0, 300)}`);
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch (e) {
          throw new Error(`planner output is not valid JSON: ${e instanceof Error ? e.message : String(e)}. Raw: ${text.slice(0, 300)}`);
        }
      }
    }
  }
  throw new Error(`unbalanced JSON in planner output. Raw: ${text.slice(0, 300)}`);
}

export class Planner {
  constructor(readonly llm: LLMClient) {}

  async propose(input: {
    objective: string;
    agents: AvailableAgent[];
    constraints?: PlanConstraints;
  }): Promise<TeamProposal> {
    const prompt = [
      `Objective: ${input.objective}`,
      "",
      "Available agents:",
      ...input.agents.map(
        (a) =>
          `- ${a.id} (${a.name})${a.capabilities?.length ? ` caps: ${a.capabilities.join(", ")}` : ""}${a.profile ? `\n    profile: ${a.profile}` : ""}`,
      ),
      input.constraints?.requiredLeadAgentId ? `\nHard constraint: lead MUST be ${input.constraints.requiredLeadAgentId}` : "",
      input.constraints?.requiredMemberIds?.length ? `Hard constraint: must include members ${input.constraints.requiredMemberIds.join(", ")}` : "",
    ].join("\n");

    const raw = await this.llm.complete({ system: SYSTEM, prompt });
    const proposal = extractJson(raw) as TeamProposal;
    if (!proposal.leadAgentId || !Array.isArray(proposal.members) || !proposal.workflow?.tasks) {
      throw new Error("planner output missing required fields");
    }
    return proposal;
  }

  /** Second-pass review: does the graph match its pattern + is it minimal? Defensive — any
   *  parse failure or missing `ok` is treated as "sound" so it never blocks planning. */
  async critique(input: { objective: string }, proposal: TeamProposal): Promise<{ ok: boolean; issues: string }> {
    try {
      const prompt = `Objective: ${input.objective}\nPlan: ${JSON.stringify({ pattern: proposal.pattern, tasks: proposal.workflow.tasks })}`;
      const r = extractJson(await this.llm.complete({ system: CRITIQUE_SYSTEM, prompt })) as { ok?: boolean; issues?: string };
      return { ok: r.ok !== false, issues: r.issues ?? "" };
    } catch {
      return { ok: true, issues: "" };
    }
  }

  /** Regenerate the plan once, given the concrete issues found by validation/critique. */
  async revise(
    input: { objective: string; agents: AvailableAgent[]; constraints?: PlanConstraints },
    prev: TeamProposal,
    issues: string,
  ): Promise<TeamProposal> {
    const prompt = [
      `Objective: ${input.objective}`,
      "Available agents:",
      ...input.agents.map((a) => `- ${a.id} (${a.name})${a.profile ? `\n    profile: ${a.profile}` : ""}`),
      `\nYour previous plan (pattern=${prev.pattern}) had these problems — fix them and re-emit the full JSON:`,
      issues,
      `Previous plan: ${JSON.stringify(prev)}`,
    ].join("\n");
    const proposal = extractJson(await this.llm.complete({ system: SYSTEM, prompt })) as TeamProposal;
    if (!proposal.leadAgentId || !Array.isArray(proposal.members) || !proposal.workflow?.tasks) {
      throw new Error("planner revise output missing required fields");
    }
    return proposal;
  }
}

/** Normalize every agent id in a proposal to the full `name@team` form. LLMs often return
 *  a bare name ("researcher"); left as-is that breaks the team id (→ "team") and makes the
 *  executor read the wrong agent file. We resolve bare ids against the available agents,
 *  and append the resolved team to anything still bare (e.g. a proposed member's name). */
export function normalizeProposal(proposal: TeamProposal, agents: AvailableAgent[]): TeamProposal {
  const byName = new Map<string, string>();
  for (const a of agents) {
    byName.set(a.id, a.id);
    byName.set(a.id.split("@")[0], a.id);
    byName.set(a.name, a.id);
  }
  const known = (raw?: string) => (raw ? byName.get(raw) : undefined);
  const lead = known(proposal.leadAgentId) ?? proposal.leadAgentId;
  const teamId = lead.includes("@")
    ? lead.split("@")[1]
    : agents[0]?.id.split("@")[1] ?? "cosmos";

  const resolve = (raw?: string): string | undefined => {
    if (!raw) return raw;
    const hit = byName.get(raw);
    if (hit) return hit;
    return raw.includes("@") ? raw : `${raw}@${teamId}`;
  };

  const leadId = resolve(proposal.leadAgentId) as string;
  const tasks = proposal.workflow.tasks.map((t) => ({ ...t, assigneeAgentId: resolve(t.assigneeAgentId) as string }));
  const members = proposal.members.map((m) => ({
    ...m,
    agentId: m.agentId ? resolve(m.agentId) : m.agentId,
    createFromAgentId: m.createFromAgentId ? resolve(m.createFromAgentId) : m.createFromAgentId,
  }));

  // Guarantee the team is self-consistent: the lead, and every KNOWN agent an assignee
  // points at, must be a confirmed member — LLMs routinely assign work to the lead (or to a
  // roster agent) without also listing it in `members`, which fails Controller validation.
  const knownIds = new Set(agents.map((a) => a.id));
  const have = new Set(members.filter((m) => m.agentId).map((m) => m.agentId as string));
  const ensure = (id: string | undefined, role: string) => {
    if (id && knownIds.has(id) && !have.has(id)) {
      members.push({ agentId: id, role });
      have.add(id);
    }
  };
  ensure(leadId, "lead");
  for (const t of tasks) ensure(t.assigneeAgentId, "member");

  return { ...proposal, leadAgentId: leadId, members, workflow: { ...proposal.workflow, tasks } };
}

/** Convert a TeamProposal into a runnable CreateTeamRunInput (tasks start pending). */
export function proposalToRunInput(proposal: TeamProposal, constraints?: PlanConstraints): CreateTeamRunInput {
  const teamId = constraints?.teamId ?? proposal.leadAgentId.split("@")[1] ?? "team";
  const tasks: WorkflowTask[] = proposal.workflow.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    instructions: t.instructions,
    assigneeAgentId: t.assigneeAgentId,
    dependsOn: t.dependsOn ?? [],
    decision: t.decision ?? "fa",
    status: "pending",
  }));
  const confirmed = proposal.members.filter((m) => m.agentId);
  const candidates = proposal.members.filter((m) => !m.agentId && m.createFromAgentId);
  const proposedMembers: ProposedMember[] = candidates.map((m) => ({
    tentativeId: `${m.proposedName ?? "new-agent"}@${teamId}`,
    name: m.proposedName ?? "new-agent",
    role: m.role,
    createFromAgentId: m.createFromAgentId,
    reason: m.reason,
  }));

  return {
    team: {
      id: teamId,
      name: constraints?.teamName ?? teamId,
      leadAgentId: proposal.leadAgentId,
      members: confirmed.map((m) => ({ agentId: m.agentId as string, role: m.role })),
    },
    objective: proposal.objective,
    pattern: proposal.pattern,
    rationale: proposal.rationale,
    workflow: { id: `wf-${Date.now()}`, version: proposal.workflow.version ?? 1, tasks },
    proposedMembers: proposedMembers.length > 0 ? proposedMembers : undefined,
  };
}
