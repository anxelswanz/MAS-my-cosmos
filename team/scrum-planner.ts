// Scrum role assignment (doc: scrum-mode). At propose time we ONLY assign the three Scrum
// roles from the available agents — the Product Backlog and Sprints are NOT pre-baked here.
// They are produced LIVE by the Planner AGENT after Start (it writes plan.json, which the
// orchestrator reads). Ratio: exactly 1 Planner + 1 Evaluator, and every remaining agent is a
// Generator (the Planner spreads sprints across them).
import { extractJson, type AvailableAgent, type LLMClient, type PlanConstraints } from "./planner.ts";
import type {
  BacklogItem,
  CreateTeamRunInput,
  ScrumState,
  Sprint,
  TeamSnapshot,
} from "./orchestration-types.ts";

export interface ScrumRoles {
  planner: string; // full agent id
  evaluator: string;
  generators: string[]; // one or more
}

export interface ScrumProposal {
  teamName: string;
  roles: ScrumRoles;
}

const SYSTEM = [
  "You are the Cosmos Scrum role-caster. Given an objective and the available agents, assign the",
  "three Scrum roles. Do NOT plan any backlog or sprints — that is the Planner's live job later.",
  "Rules:",
  "- Pick exactly ONE planner and ONE evaluator; every OTHER agent becomes a generator.",
  "- Use each agent's NAME + profile as a strong hint (an agent named 'planner'/'pm'/'lead' →",
  "  planner; 'evaluator'/'qa'/'tester'/'reviewer' → evaluator; coders/builders → generator).",
  "- All ids MUST be full name@team ids exactly as shown in Available agents; no duplicates.",
  "Respond with ONLY JSON, no prose:",
  '{"teamName":string,"roles":{"planner":string,"evaluator":string,"generators":[string]}}',
].join("\n");

export async function proposeScrum(
  llm: LLMClient,
  input: { objective: string; agents: AvailableAgent[]; constraints?: PlanConstraints },
): Promise<ScrumProposal> {
  if (input.agents.length < 3) throw new Error("scrum needs at least 3 agents (planner/generator/evaluator)");
  const prompt = [
    `Objective: ${input.objective}`,
    "",
    "Available agents:",
    ...input.agents.map((a) => `- ${a.id} (${a.name})${a.profile ? `\n    profile: ${a.profile}` : ""}`),
    input.constraints?.requiredLeadAgentId ? `\nPrefer ${input.constraints.requiredLeadAgentId} as planner if suitable.` : "",
  ].join("\n");

  const raw = await llm.complete({ system: SYSTEM, prompt });
  const p = extractJson(raw) as ScrumProposal;

  const ids = new Set(input.agents.map((a) => a.id));
  const resolve = (v: string): string =>
    ids.has(v) ? v : input.agents.find((a) => a.name === v || a.id.split("@")[0] === v)?.id ?? v;
  if (!p.roles) throw new Error("scrum role-caster: missing roles");
  const planner = resolve(p.roles.planner);
  const evaluator = resolve(p.roles.evaluator);
  let generators = (p.roles.generators ?? []).map(resolve).filter((id) => ids.has(id) && id !== planner && id !== evaluator);
  // Fallback: anyone not planner/evaluator is a generator (so no agent is silently dropped).
  if (generators.length === 0) {
    generators = input.agents.map((a) => a.id).filter((id) => id !== planner && id !== evaluator);
  }
  if (!ids.has(planner) || !ids.has(evaluator) || planner === evaluator || generators.length === 0) {
    throw new Error("scrum role-caster: need 1 planner + 1 evaluator + ≥1 generator, all distinct available agents");
  }
  return { teamName: p.teamName ?? planner.split("@")[1] ?? "Scrum", roles: { planner, evaluator, generators } };
}

/** Build a runnable CreateTeamRunInput: the team (planner + generators + evaluator) with an
 *  EMPTY scrum state. The Planner fills backlog + sprints live after Start. */
export function scrumToRunInput(
  proposal: ScrumProposal,
  objective: string,
  constraints?: PlanConstraints,
): CreateTeamRunInput {
  const { planner, evaluator, generators } = proposal.roles;
  const teamId = constraints?.teamId ?? planner.split("@")[1] ?? "team";
  const team: TeamSnapshot = {
    id: teamId,
    name: constraints?.teamName ?? proposal.teamName ?? teamId,
    leadAgentId: planner, // the Planner leads a Scrum team
    members: [
      { agentId: planner, role: "planner" },
      ...generators.map((g) => ({ agentId: g, role: "generator" })),
      { agentId: evaluator, role: "evaluator" },
    ],
  };
  const scrum: ScrumState = { backlog: [], sprints: [], replans: 0 };
  return {
    team,
    objective,
    workflow: { id: `wf-${teamId}`, version: 1, tasks: [] },
    mode: "scrum",
    scrum,
  };
}

// ---- plan.json (written LIVE by the Planner agent) ---------------------------------------

interface RawPlan {
  backlog?: Array<{ title?: string; priority?: number }>;
  sprints?: Array<{ name?: string; goal?: string; deliverables?: string[]; backlogTitles?: string[]; generator?: string }>;
}

/** Parse the Planner's plan.json into backlog + sprints. Sprints are assigned to generators:
 *  by the Planner's `generator` hint if it resolves, else round-robin across the generators.
 *  Tolerant of partial/streaming writes (returns what parses). */
export function parsePlan(raw: string, generators: string[]): { backlog: BacklogItem[]; sprints: Sprint[] } | null {
  let data: RawPlan;
  try {
    data = extractJson(raw) as RawPlan;
  } catch {
    return null;
  }
  const backlog: BacklogItem[] = (data.backlog ?? [])
    .filter((b) => b.title)
    .map((b, i) => ({ id: `b${i + 1}`, title: b.title!.trim(), priority: b.priority ?? i + 1, status: "todo" as const }))
    .sort((a, b) => a.priority - b.priority);
  const byTitle = new Map(backlog.map((b) => [b.title, b]));

  const resolveGen = (hint: string | undefined, idx: number): string => {
    if (hint) {
      const hit = generators.find((g) => g === hint || g.split("@")[0] === hint);
      if (hit) return hit;
    }
    return generators[idx % generators.length];
  };

  const sprints: Sprint[] = (data.sprints ?? [])
    .filter((s) => s.name || s.goal)
    .map((s, i) => {
      const items = (s.backlogTitles ?? []).map((t) => byTitle.get(t.trim())).filter((b): b is BacklogItem => !!b);
      const sprintId = `s${i + 1}`;
      for (const it of items) {
        it.status = "in_sprint";
        it.sprintId = sprintId;
      }
      return {
        id: sprintId,
        index: i + 1,
        name: s.name || `Sprint ${i + 1}`,
        goal: s.goal ?? "",
        deliverables: s.deliverables ?? [],
        backlogItemIds: items.map((b) => b.id),
        assigneeGeneratorId: resolveGen(s.generator, i),
        status: "pending" as const,
      };
    });
  if (backlog.length === 0 && sprints.length === 0) return null;
  return { backlog, sprints };
}
