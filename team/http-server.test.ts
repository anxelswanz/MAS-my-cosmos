import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MemoryStore } from "./memory.ts";
import { WorkspaceStore } from "./workspace.ts";
import { TeamStore } from "./store.ts";
import { createTeamHttpServer, parseIdentity } from "./http-server.ts";

let root: string;
let httpServer: Server;
let port: number;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-http-"));
  const store = new TeamStore(root);
  const memory = new MemoryStore(root);
  const workspace = new WorkspaceStore(root);
  await store.createTeam("s", { description: "d" });
  await store.addMember("s", { agentId: "lead@s", name: "lead", agentType: "leader", prompt: "p" });
  await store.addMember("s", { agentId: "a@s", name: "a", agentType: "worker", prompt: "p" });

  httpServer = createTeamHttpServer(store, memory, workspace);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  port = (httpServer.address() as { port: number }).port;
});

afterEach(() => {
  httpServer.close();
  rmSync(root, { recursive: true, force: true });
});

async function connect(agentName: string): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${port}/mcp/s/${agentName}`);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content[0]?.text ?? "";
}

test("CORS preflight allows DELETE (so the webview can delete runs cross-origin)", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/control/runs/x`, {
    method: "OPTIONS",
    headers: {
      origin: "http://localhost:1420",
      "access-control-request-method": "DELETE",
      "access-control-request-headers": "authorization",
    },
  });
  expect(res.status).toBe(204);
  expect(res.headers.get("access-control-allow-methods")).toContain("DELETE");
});

test("parseIdentity extracts session + agentName from the path", () => {
  expect(parseIdentity("/mcp/create-auth/researcher")).toEqual({ session: "create-auth", agentName: "researcher" });
  expect(parseIdentity("/nope")).toBeNull();
});

test("identity is carried by the URL path — two agents message over one HTTP server", async () => {
  const lead = await connect("lead");
  await lead.callTool({ name: "send_message", arguments: { to: "a", summary: "查文档", message: "去查文档" } });

  const a = await connect("a");
  const res = (await a.callTool({ name: "receive_messages", arguments: {} })) as {
    content: Array<{ type: string; text?: string }>;
  };
  const messages = JSON.parse(textOf(res));
  expect(messages).toHaveLength(1);
  expect(messages[0].from).toBe("lead");
  expect(messages[0].body).toBe("去查文档");

  await lead.close();
  await a.close();
});
