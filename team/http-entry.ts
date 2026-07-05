#!/usr/bin/env bun
// Sidecar entrypoint. One process serves two things:
//   /mcp/<session>/<agentName>  — agent-facing Team MCP (no token; identity in URL)
//   /control/*                  — Orchestrator control API (bearer-token guarded)
// It instantiates the OrchestrationRuntime (restoring persisted Team Runs) so the
// whole MAS runs under one Orchestrator. Prints a ready marker for the Tauri host.
//
//   MYCOSMOS_TEAM_PORT=8787 MYCOSMOS_TEAM_DIR=~/.my-cosmos bun team/http-entry.ts
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AnthropicLLMClient } from "./anthropic-llm.ts";
import { createTeamHttpServer } from "./http-server.ts";
import { MemoryStore } from "./memory.ts";
import { OrchestrationRuntime } from "./orchestration-runtime.ts";
import { TeamStore } from "./store.ts";
import { WorkspaceStore } from "./workspace.ts";

const root = process.env.MYCOSMOS_TEAM_DIR ?? join(homedir(), ".my-cosmos");
const port = Number(process.env.MYCOSMOS_TEAM_PORT ?? 8787);
const astraeaDir =
  process.env.MYCOSMOS_ASTRAEA_DIR ?? "/Users/ronghuizhong/Documents/project/astraea/astraea";

const token = process.env.MYCOSMOS_CONTROL_TOKEN ?? randomUUID();
const apiKey = process.env.ANTHROPIC_API_KEY;
const runtime = await OrchestrationRuntime.create({
  root,
  astraeaDir,
  llm: apiKey ? new AnthropicLLMClient(apiKey) : undefined,
});

// Publish port + token so the Tauri host / UI can reach the control API.
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "control.json"), JSON.stringify({ port, token }, null, 2), "utf-8");

const server = createTeamHttpServer(
  new TeamStore(root),
  new MemoryStore(root),
  new WorkspaceStore(root),
  { runtime, token },
);
server.listen(port, "127.0.0.1", () => {
  console.error(`[team-http] MCP  on http://127.0.0.1:${port}/mcp/<session>/<agentName>`);
  console.error(`[team-http] ctrl on http://127.0.0.1:${port}/control/* (token in ${root}/control.json)`);
  console.error(`[team-http] ready`); // ready marker for the Tauri host
});
