// Team MCP server: exposes the file-backed team store as MCP tools so ANY
// MCP-capable agent (astraea, claude-code, codex) can join a team and communicate
// with zero source changes. Hosted by MyCosmos; identity is injected per agent.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TeamStore } from "./store.ts";
import type { MemoryScope, MemoryStore, MemoryType } from "./memory.ts";
import type { WorkspaceStore } from "./workspace.ts";

export interface TeamServerIdentity {
  store: TeamStore;
  memory: MemoryStore;
  workspace: WorkspaceStore;
  session: string;
  agentName: string;
  // Notify the Orchestrator of a human (summarised) message so it becomes a communication
  // event / dashed edge on the canvas. Not called for structured control-flow messages.
  onMessage?: (from: string, to: string, summary: string) => void;
  // Fine-grained activity: fired on every workspace / memory tool call so the Activity Dock
  // shows what each agent is ACTUALLY doing in real time (wrote X, read Y, saved memory…).
  onActivity?: (agentName: string, action: string, detail: string) => void;
}

const memoryType = z.enum(["user", "feedback", "project", "reference"]);

const structuredMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("shutdown_request"), requestId: z.string(), reason: z.string().optional() }),
  z.object({ type: z.literal("shutdown_response"), requestId: z.string(), approve: z.boolean(), reason: z.string().optional() }),
  z.object({ type: z.literal("plan_approval_response"), requestId: z.string(), approve: z.boolean(), feedback: z.string().optional() }),
]);

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function createTeamServer({ store, memory, workspace, session, agentName, onMessage, onActivity }: TeamServerIdentity): McpServer {
  const server = new McpServer({ name: "mycosmos-team", version: "0.1.0" });
  const activity = (action: string, detail: string) => onActivity?.(agentName, action, detail);

  // Workspace file I/O via MCP — bypasses astraea's native file-write approval gate
  // (so cosmos-spawned agents write without a TTY prompt) while cosmos confines every
  // path to the team workspace. Agents are told to use these instead of native tools.
  server.registerTool(
    "ws_write",
    {
      title: "Write a file in the team workspace",
      description: "Write (create/overwrite) a file. Path is relative to the shared team workspace. Use this instead of native file tools.",
      inputSchema: { path: z.string(), content: z.string() },
    },
    async ({ path, content }) => {
      try {
        await workspace.write(session, path, content);
        activity("write", path);
        return ok({ written: path });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    "ws_read",
    {
      title: "Read a file in the team workspace",
      description: "Read a file. Path is relative to the shared team workspace.",
      inputSchema: { path: z.string() },
    },
    async ({ path }) => {
      try {
        const content = await workspace.read(session, path);
        activity("read", path);
        return ok({ path, content });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    "ws_list",
    {
      title: "List files in the team workspace",
      description: "List entries under a workspace sub-path (default: root).",
      inputSchema: { path: z.string().optional() },
    },
    async ({ path }) => {
      try {
        const listed = await workspace.list(session, path ?? ".");
        activity("list", path ?? ".");
        return ok(listed);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  const privateScope: MemoryScope = { kind: "private", agentId: `${agentName}@${session}` };
  // `session` here is the team id from the /mcp/{teamId}/{agent} route — team memory is keyed
  // by the persistent team id so a reusable squad accumulates memory across runs.
  const teamScope: MemoryScope = { kind: "team", teamId: session };

  const rememberSchema = {
    name: z.string().describe("short kebab-case slug identifying this memory"),
    type: memoryType,
    summary: z.string().describe("5-10 word hook shown in the memory index"),
    body: z.string().describe("the fact to remember"),
  };

  const registerRemember = (tool: string, scope: MemoryScope, what: string) =>
    server.registerTool(
      tool,
      { title: `Save a ${what} memory`, description: `Persist a durable ${what} memory. Updates in place if the same name exists.`, inputSchema: rememberSchema },
      async ({ name, type, summary, body }) => {
        await memory.remember(scope, { name, type: type as MemoryType, summary, body });
        activity("remember", `${what}:${name}`);
        return ok({ saved: name });
      },
    );

  const registerRecall = (tool: string, scope: MemoryScope, what: string) =>
    server.registerTool(
      tool,
      { title: `Recall ${what} memory`, description: `Keyword-search your ${what} memory and return matching entries.`, inputSchema: { query: z.string() } },
      async ({ query }) => {
        const hits = await memory.recall(scope, query);
        activity("recall", `${what}:${query}`);
        return ok(hits);
      },
    );

  registerRemember("remember", privateScope, "private");
  registerRecall("recall", privateScope, "private");
  registerRemember("team_remember", teamScope, "team");
  registerRecall("team_recall", teamScope, "team");

  server.registerTool(
    "send_message",
    {
      title: "Send a message to a teammate",
      description:
        'Send to a teammate name, or "*" to broadcast (expensive — use sparingly). ' +
        "Plain-text messages MUST include a 5-10 word `summary`. " +
        "Control-flow (shutdown/plan) travels as a structured `message` object and cannot be broadcast.",
      inputSchema: {
        to: z.string(),
        summary: z.string().optional(),
        message: z.union([z.string(), structuredMessage]),
      },
    },
    async ({ to, summary, message }) => {
      try {
        await store.sendMessage(session, { from: agentName, to, summary, body: message });
        // Plain-text (summarised) messages are collaboration; structured control-flow is not.
        if (typeof message === "string" && summary) onMessage?.(agentName, to, summary);
        return ok({ delivered: true });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    "receive_messages",
    {
      title: "Read your unread messages",
      description: "Return your unread inbox messages and mark them read.",
      inputSchema: {},
    },
    async () => {
      const inbox = await store.readInbox(session, agentName);
      const unread = inbox.filter((m) => !m.read);
      if (unread.length > 0) {
        await store.markRead(session, agentName, unread.map((m) => m.id));
      }
      return ok(unread);
    },
  );

  server.registerTool(
    "list_peers",
    {
      title: "List teammates",
      description: "List the team roster (name, role, active status). Discover who to message.",
      inputSchema: {},
    },
    async () => {
      const registry = await store.readRegistrySafe(session);
      return ok(
        registry.members.map((m) => ({
          name: m.name,
          agentId: m.agentId,
          agentType: m.agentType,
          isActive: m.isActive,
        })),
      );
    },
  );

  server.registerTool(
    "get_registry",
    {
      title: "Read the full team registry",
      description: "Read the complete team topology (registry.json): leader + all members.",
      inputSchema: {},
    },
    async () => ok(await store.readRegistrySafe(session)),
  );

  return server;
}
