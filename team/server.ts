#!/usr/bin/env bun
// Stdio entrypoint for the Team MCP server. An agent registers it with, e.g.:
//   astraea mcp add --transport stdio \
//     -e MYCOSMOS_TEAM_SESSION=create-auth -e MYCOSMOS_AGENT_NAME=researcher \
//     team "bun /path/to/app/team/server.ts"
// Identity (session + agent name) is injected via env, so one binary serves every agent.

import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MemoryStore } from "./memory.ts";
import { WorkspaceStore } from "./workspace.ts";
import { TeamStore } from "./store.ts";
import { createTeamServer } from "./mcp-server.ts";

const root = process.env.MYCOSMOS_TEAM_DIR ?? join(homedir(), ".my-cosmos");
const session = process.env.MYCOSMOS_TEAM_SESSION;
const agentName = process.env.MYCOSMOS_AGENT_NAME;

if (!session || !agentName) {
  console.error(
    "[team-mcp] MYCOSMOS_TEAM_SESSION and MYCOSMOS_AGENT_NAME must be set (agent identity).",
  );
  process.exit(1);
}

const store = new TeamStore(root);
const server = createTeamServer({ store, memory: new MemoryStore(root), workspace: new WorkspaceStore(root), session, agentName });
await server.connect(new StdioServerTransport());
