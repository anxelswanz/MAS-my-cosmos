// Team subsystem data model. Shared by the file store and the Team MCP server.
// Mirrors the redesign: environment-mediated team comms (registry + file mailbox),
// ported from Claude Code's agent-teams into a MyCosmos-hosted MCP server.

/** A persistent team member, recorded in registry.json. */
export interface Member {
  agentId: string; // deterministic identity: agentName@teamName
  name: string;
  joinedAt: number;
  agentType: string; // 'leader' | 'researcher' | ... (role)
  prompt: string; // the task/role prompt it was spawned with
  isActive: boolean; // false when idle / shut down
  feature?: string; // avatar icon id (the {feature}, reused from the gallery)
  model?: string;
}

/** registry.json — the single source of truth for one team session's topology. */
export interface Registry {
  name: string; // session name, e.g. "create-auth"
  description: string;
  createdAt: number;
  leader: string; // leader agentId, or '' if none yet
  members: Member[];
}

/** Control-flow messages travel as structured JSON (never broadcast). */
export type StructuredMessage =
  | { type: "shutdown_request"; requestId: string; reason?: string }
  | { type: "shutdown_response"; requestId: string; approve: boolean; reason?: string }
  | { type: "plan_approval_response"; requestId: string; approve: boolean; feedback?: string };

/** One mailbox entry. Body is either natural-language text or a structured message. */
export interface Message {
  id: string;
  from: string;
  to: string; // recipient name (broadcasts are expanded on write, so this is concrete)
  summary?: string; // mandatory 5-10 word preview when body is a plain string
  body: string | StructuredMessage;
  timestamp: number;
  read: boolean;
}

export const BROADCAST = "*";
