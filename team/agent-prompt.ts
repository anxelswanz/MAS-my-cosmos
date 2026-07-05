// Shared "how we talk to an agent" convention, used by every AgentExecutor backend
// (astraea, claude-code, codex): the same identity/prompt shape and the same
// MYCOSMOS_RESULT: marker-line convention for reporting completion, so the three
// backends stay interchangeable from the Orchestrator's point of view.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentExecutionContext } from "./task-runner.ts";

interface PromptAgent {
  id: string;
  name: string;
  personality: string;
}

/** The stable part of an agent's prompt: who it is + the team-collaboration/result-
 *  reporting contract. Doesn't change task to task, so backends that support a separate
 *  system-prompt slot (claude-code's --system-prompt, codex's developer_instructions)
 *  should put this there — it stays valid across a resumed session. */
export function buildIdentityPrompt(agent: PromptAgent, role: string, teamName: string, soul = ""): string {
  // SOUL.md is the agent's role/persona (falls back to the legacy personality field).
  const persona = soul.trim() || agent.personality.trim();
  return [
    `You are ${agent.name}, role: ${role}, in team ${teamName}.`,
    persona && `── Who you are (SOUL) ──\n${persona}`,
    "To coordinate with a teammate, use cosmos send_message (to: their name, with a 5-10 word summary); use receive_messages to read your inbox. These make your collaboration visible.",
    "Write deliverables into the shared workspace with ws_write. Do NOT write to inboxes or other internal paths.",
    "Your VERY LAST output line MUST be exactly this (no prose after it), so the summary is clean:",
    'MYCOSMOS_RESULT: {"summary":"5-10 word completion summary","artifactPaths":["relative/file.md"]}',
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The per-task part of the prompt: notes, objective, current task, workspace pointer.
 *  Belongs in the task body (stdin), not the system prompt, so a resumed session gets
 *  fresh task content without re-stating identity. */
export function buildTaskPrompt(context: AgentExecutionContext, workspace: string, memory = ""): string {
  return [
    memory.trim() && `── Your notes (MEMORY) ──\n${memory.trim()}`,
    `Team objective: ${context.run.objective}`,
    `Current task: ${context.task.title}\n${context.task.instructions}`,
    `Shared workspace: ${workspace}. Use cosmos ws_write/ws_read/ws_list for team files.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Full single-shot prompt (identity + task combined) for backends with no separate
 *  system-prompt slot, e.g. astraea's headless mode. */
export function buildAgentPrompt(
  context: AgentExecutionContext,
  agent: PromptAgent,
  workspace: string,
  soul = "",
  memory = "",
): string {
  const role =
    context.run.team.members.find((member) => member.agentId === agent.id)?.role ?? "member";
  return [
    buildIdentityPrompt(agent, role, context.run.team.name, soul),
    buildTaskPrompt(context, workspace, memory),
  ].join("\n\n");
}

/** Parse the trailing `MYCOSMOS_RESULT: {...}` marker line out of an agent's raw text
 *  output. Falls back to the last non-empty line (usually the conclusion, not the
 *  chain-of-thought preamble) when the marker is missing or malformed. */
export function parseResultMarker(
  output: string,
  taskTitle: string,
): { summary: string; markerArtifacts: string[] } {
  const marker = "MYCOSMOS_RESULT:";
  const markerLine = output
    .split(/\r?\n/)
    .reverse()
    .find((c) => c.trim().startsWith(marker));

  let summary = "";
  let markerArtifacts: string[] = [];
  if (markerLine) {
    try {
      const parsed = JSON.parse(markerLine.trim().slice(marker.length).trim()) as {
        summary?: unknown;
        artifactPaths?: unknown;
      };
      if (typeof parsed.summary === "string") summary = parsed.summary;
      if (Array.isArray(parsed.artifactPaths)) {
        markerArtifacts = parsed.artifactPaths.filter((p): p is string => typeof p === "string");
      }
    } catch {
      /* fall through to text summary */
    }
  }
  if (!summary) {
    const clean = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.includes(marker));
    summary = (clean[clean.length - 1] ?? "").slice(0, 200) || `${taskTitle} completed`;
  }
  return { summary, markerArtifacts };
}

export function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Read an agent identity doc (SOUL.md / MEMORY.md) under rootDir/agents/{id}/; "" when absent. */
export async function readIdentityDoc(rootDir: string, agentId: string, file: string): Promise<string> {
  try {
    return await readFile(join(rootDir, "agents", safeName(agentId), file), "utf-8");
  } catch {
    return "";
  }
}
