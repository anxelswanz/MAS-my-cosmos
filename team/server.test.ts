import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TeamStore } from "./store.ts";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "server.ts");

let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-stdio-"));
  const store = new TeamStore(root);
  await store.createTeam("s", { description: "d" });
  await store.addMember("s", { agentId: "lead@s", name: "lead", agentType: "leader", prompt: "p" });
  await store.addMember("s", { agentId: "a@s", name: "a", agentType: "worker", prompt: "p" });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function spawnAgentClient(agentName: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: "bun",
    args: [entry],
    env: { ...process.env, MYCOSMOS_TEAM_DIR: root, MYCOSMOS_TEAM_SESSION: "s", MYCOSMOS_AGENT_NAME: agentName },
  });
  const client = new Client({ name: "test", version: "1" });
  return client.connect(transport).then(() => client);
}

test("stdio entrypoint exposes the team tools", async () => {
  const lead = await spawnAgentClient("lead");
  const { tools } = await lead.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "get_registry",
    "list_peers",
    "recall",
    "receive_messages",
    "remember",
    "send_message",
    "team_recall",
    "team_remember",
    "ws_list",
    "ws_read",
    "ws_write",
  ]);
  await lead.close();
});

test("two agents communicate over stdio through the shared team dir", async () => {
  const lead = await spawnAgentClient("lead");
  await lead.callTool({ name: "send_message", arguments: { to: "a", summary: "查文档", message: "去查文档" } });

  const a = await spawnAgentClient("a");
  const res = (await a.callTool({ name: "receive_messages", arguments: {} })) as {
    content: Array<{ type: string; text?: string }>;
  };
  const messages = JSON.parse(res.content[0].text ?? "[]");
  expect(messages).toHaveLength(1);
  expect(messages[0].body).toBe("去查文档");

  await lead.close();
  await a.close();
});
