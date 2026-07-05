// HTTP Team MCP server (option A): ONE MyCosmos-hosted server that every agent
// connects to. Identity is carried in the URL path — /mcp/<session>/<agentName> —
// so a single endpoint serves the whole team and MyCosmos sees every call.
// Stateless mode: each request is independent (our tools are file-backed).
//
// An agent registers it with, e.g.:
//   astraea mcp add --transport http team http://127.0.0.1:8787/mcp/create-auth/researcher
import { createServer, type Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { handleControlRequest } from "./control-api.ts";
import { createTeamServer } from "./mcp-server.ts";
import { MemoryStore } from "./memory.ts";
import type { OrchestrationRuntime } from "./orchestration-runtime.ts";
import { WorkspaceStore } from "./workspace.ts";
import { TeamStore } from "./store.ts";

/** Token-guarded control API for the Orchestrator, mounted at /control/*. */
export interface ControlMount {
  runtime: OrchestrationRuntime;
  token: string;
}

/** Parse /mcp/<session>/<agentName> → identity, or null if the path doesn't match. */
export function parseIdentity(pathname: string): { session: string; agentName: string } | null {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "mcp" || parts.length < 3) return null;
  return { session: decodeURIComponent(parts[1]), agentName: decodeURIComponent(parts[2]) };
}

export function createTeamHttpServer(
  store: TeamStore,
  memory: MemoryStore,
  workspace: WorkspaceStore,
  control?: ControlMount,
): Server {
  return createServer(async (req, res) => {
    // CORS: the Tauri webview (origin http://localhost:1420 in dev / tauri://localhost)
    // calls /control/* cross-origin. The API is local + token-guarded, so allow it.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    // Orchestrator control API (token-guarded) takes /control/*; agents use /mcp/*.
    if (control && (await handleControlRequest(req, res, control.runtime, control.token))) return;

    const identity = parseIdentity(new URL(req.url ?? "/", "http://localhost").pathname);
    if (!identity) {
      res.writeHead(404).end("expected /mcp/<session>/<agentName>");
      return;
    }
    if (req.method !== "POST") {
      // Stateless server: no SSE / session stream, only request-response POST.
      res.writeHead(405).end("method not allowed");
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
    } catch {
      res.writeHead(400).end("invalid json");
      return;
    }

    const server = createTeamServer({
      store,
      memory,
      workspace,
      session: identity.session,
      agentName: identity.agentName,
      onMessage: control
        ? (from, to, summary) => control.runtime.recordTeamMessage(identity.session, from, to, summary)
        : undefined,
      onActivity: control
        ? (agentName, action, detail) => control.runtime.recordActivity(identity.session, agentName, action, detail)
        : undefined,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
}
