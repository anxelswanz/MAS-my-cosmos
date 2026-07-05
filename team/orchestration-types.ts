export type TeamRunStatus =
  | "draft"
  | "planning"
  | "awaiting_approval"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskRunStatus =
  | "pending"
  | "ready"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type DecisionStrategy = "fa" | "sa" | "cr" | "cd";

// The orchestration STRUCTURE the Planner chose for this objective (doc: orchestrator-
// structure). The Planner picks ONE pattern first, then lays the task graph out within that
// pattern's template — instead of always emitting a free-form DAG.
export type OrchestrationPattern =
  | "single" // one specialist, one step
  | "chain" // linear pipeline (clean fixed decomposition)
  | "route" // dispatch to the single best-fit specialist
  | "parallel-section" // independent subtasks fan-out + synthesis
  | "parallel-vote" // same task N× + aggregate (accuracy / variance)
  | "orchestrator-workers" // dynamic decomposition into a DAG (unpredictable subtasks)
  | "hierarchical" // layered manager → sub-managers → workers
  | "debate" // opposing agents debate over rounds + a judge adjudicates
  | "evaluator-optimizer" // generate → evaluate → revise loop against clear criteria
  | "environment-mediated"; // agents coordinate via shared workspace/state, not point-to-point
export type AgentExecutionErrorKind =
  | "transient"
  | "capability"
  | "permission"
  | "workflow"
  | "crash";

export interface TeamMemberAssignment {
  agentId: string;
  role: string;
}

export interface TeamSnapshot {
  id: string;
  name: string;
  leadAgentId: string;
  members: TeamMemberAssignment[];
}

export interface WorkflowTask {
  id: string;
  title: string;
  instructions: string;
  assigneeAgentId: string;
  dependsOn: string[];
  decision: DecisionStrategy;
  status: TaskRunStatus;
  attempts?: number;
  result?: {
    summary: string;
    artifactPaths: string[];
    completedAt: number;
  };
  lastError?: {
    kind: AgentExecutionErrorKind;
    message: string;
    occurredAt: number;
  };
}

export interface Workflow {
  id: string;
  version: number;
  tasks: WorkflowTask[];
}

// A candidate teammate the Planner proposed but the user hasn't confirmed (Q8/HITL).
// Rendered as a dashed node; not a real member until confirmed. On confirm, if
// createFromAgentId is set the agent is copied as a new role instance (Q10).
export interface ProposedMember {
  tentativeId: string; // placeholder assignee id in the workflow until confirmed
  name: string;
  role: string;
  createFromAgentId?: string;
  reason?: string;
}

// Collaboration mode (doc: scrum-mode). "workflow" = the waterfall-ish task DAG. "scrum" =
// an iterative Product Backlog → Sprints loop with a Generator/Evaluator contract per sprint.
export type CollaborationMode = "workflow" | "scrum";

// ---- Scrum payload (only present when mode === "scrum") -------------------------------
export type BacklogItemStatus = "todo" | "in_sprint" | "done";

export interface BacklogItem {
  id: string;
  title: string;
  priority: number; // lower = higher priority (rank); UI shows the top X
  status: BacklogItemStatus;
  sprintId?: string; // the sprint that pulled this item in
}

// The Generator↔Evaluator agreement for a sprint. Acceptance is OWNED by the Evaluator and
// must be EXECUTABLE: `verifyCommand` is a real command whose exit code is the verdict (not
// a vibe). Absent/agreed=false until both sides sign off.
export interface SprintContract {
  definitionOfDone: string;
  acceptanceCriteria: string; // human-readable, derived from the Planner's deliverables
  verifyCommand: string; // executable — run in the workspace, exit 0 = pass
  agreed: boolean;
  rounds: number; // how many negotiation rounds it took
}

export type SprintStatus =
  | "pending"
  | "negotiating"
  | "building"
  | "evaluating"
  | "done"
  | "blocked" // exhausted build/eval budget without passing
  | "replanning"; // contract couldn't be agreed → kicked back to Planner

export interface Sprint {
  id: string;
  index: number; // 1-based sprint number
  name: string;
  goal: string;
  deliverables: string[];
  backlogItemIds: string[];
  assigneeGeneratorId?: string; // which Generator builds this sprint (multi-generator teams)
  contract?: SprintContract;
  status: SprintStatus;
  buildRounds?: number; // build↔eval iterations spent
  lastVerdict?: { passed: boolean; output: string; at: number };
  feedback?: string; // latest Evaluator feedback fed back to the Generator
}

export interface ScrumState {
  backlog: BacklogItem[];
  sprints: Sprint[];
  currentSprintId?: string;
  replans: number; // how many times the whole plan was kicked back to the Planner
}

export interface CreateTeamRunInput {
  team: TeamSnapshot;
  objective: string;
  workflow: Workflow;
  mode?: CollaborationMode; // default "workflow"
  pattern?: OrchestrationPattern; // the structure the Planner chose (workflow mode)
  rationale?: string; // one line: why this structure fits the objective (shown in the UI)
  scrum?: ScrumState; // present iff mode === "scrum"
  proposedMembers?: ProposedMember[];
  // Shared output folder for this run. Absent → the default team workspace under
  // ~/.my-cosmos/teams/<team>/workspace. Set to point agents at an existing folder.
  workspaceDir?: string;
}

export interface TeamRun extends CreateTeamRunInput {
  id: string;
  status: TeamRunStatus;
  holdsExecutionSlot: boolean;
  createdAt: number;
  updatedAt: number;
}
