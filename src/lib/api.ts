// Thin wrappers around the Rust backend (Tauri commands).
// Agent execution now flows through the Orchestrator control API (see orchestration.ts),
// not per-agent Tauri commands — those were removed.
import { invoke } from "@tauri-apps/api/core";
import type { Agent, Team } from "../types";

export async function listAgents(): Promise<Agent[]> {
  return invoke<Agent[]>("list_agents");
}

export async function saveAgent(agent: Agent): Promise<void> {
  await invoke("save_agent", { agent });
}

export async function deleteAgent(id: string): Promise<void> {
  await invoke("delete_agent", { id });
}

// Agent identity documents (folder layout): SOUL.md / MEMORY.md / EXPERIENCE.md.
export type AgentDoc = "soul" | "memory" | "experience";

export async function readAgentDoc(id: string, doc: AgentDoc): Promise<string> {
  return invoke<string>("read_agent_doc", { id, doc });
}

export async function writeAgentDoc(id: string, doc: AgentDoc, content: string): Promise<void> {
  await invoke("write_agent_doc", { id, doc, content });
}

export const MEMORY_CHAR_LIMIT = 2200; // Hermes-model bound for MEMORY.md

// --- Teams (reusable squads) -------------------------------------------------
export async function listTeams(): Promise<Team[]> {
  return invoke<Team[]>("list_teams");
}

// Direct upsert by id — used for rename / edits.
export async function saveTeam(team: Team): Promise<Team> {
  return invoke<Team>("save_team", { team });
}

// Create a team explicitly (≥1 member, all team-less, Leader ∈ members). Throws if any member is
// already in another team (one agent → one team).
export async function createTeam(
  name: string,
  memberIds: string[],
  leadAgentId: string | null,
): Promise<Team> {
  return invoke<Team>("create_team", { name, memberIds, leadAgentId });
}

export async function addTeamMember(teamId: string, agentId: string): Promise<Team> {
  return invoke<Team>("add_team_member", { teamId, agentId });
}

// Returns null when removing the last member dissolved the team.
export async function removeTeamMember(teamId: string, agentId: string): Promise<Team | null> {
  return invoke<Team | null>("remove_team_member", { teamId, agentId });
}

export async function setTeamLeader(teamId: string, agentId: string): Promise<Team> {
  return invoke<Team>("set_team_leader", { teamId, agentId });
}

// The team an agent currently belongs to (null = team-less). For one-team enforcement in the UI.
export async function teamOfAgent(agentId: string): Promise<Team | null> {
  return invoke<Team | null>("team_of_agent", { agentId });
}

export async function deleteTeam(id: string): Promise<void> {
  await invoke("delete_team", { id });
}

// The team's accumulated memory index (MEMORY.md), or "" when none yet.
export async function readTeamMemory(id: string): Promise<string> {
  return invoke<string>("read_team_memory", { id });
}

// api_key lives in the OS keychain, never in the JSON config (Doc 02 security).
export async function setApiKey(id: string, key: string): Promise<void> {
  await invoke("set_api_key", { id, key });
}

export async function hasApiKey(id: string): Promise<boolean> {
  return invoke<boolean>("has_api_key", { id });
}

// Planner credentials for an agent: provider + model (config) + api key (keychain).
// The Orchestrator's Planner reuses the lead agent's credentials — there is no separate
// planner key. Returns null when the agent has no key yet.
export interface PlannerCredentials {
  provider: string;
  model: string;
  apiKey: string;
}

export async function plannerCredentials(id: string): Promise<PlannerCredentials | null> {
  return invoke<PlannerCredentials | null>("planner_credentials", { id });
}

// Providers the user configured in the global astraea .env. MyCosmos only offers these.
export async function astraeaProviders(): Promise<string[]> {
  return invoke<string[]>("astraea_providers");
}

// Read a produced artifact (e.g. .md) for in-app preview. workspaceDir is the run's custom
// folder if any; otherwise the default team workspace is used.
export async function readArtifact(
  team: string,
  workspaceDir: string | null,
  relPath: string,
): Promise<string> {
  return invoke<string>("read_artifact", { team, workspaceDir, relPath });
}

// Native folder picker (Codex-style "use an existing folder"). Returns null if cancelled.
export async function pickFolder(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ directory: true, multiple: false, title: "选择输出文件夹" });
  return typeof picked === "string" ? picked : null;
}
