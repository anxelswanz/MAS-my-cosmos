import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore, type Agent } from "./agent-store.ts";
import { MemoryStore } from "./memory.ts";

let root: string;
let store: AgentStore;

const src: Agent = {
  id: "researcher@cosmos",
  name: "researcher",
  team: "cosmos",
  avatar: "gallery:2",
  backend: "astraea",
  provider: "anthropic",
  model: "claude-sonnet-5",
  personality: "careful researcher",
  memory: "notes",
  x: 100,
  y: 100,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-agents-"));
  store = new AgentStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("copyAgent inherits all config but changes only name + id", async () => {
  await store.saveAgent(src);
  const copy = await store.copyAgent("researcher@cosmos", "researcher-2");

  expect(copy.id).toBe("researcher-2@cosmos");
  expect(copy.name).toBe("researcher-2");
  expect(copy.personality).toBe(src.personality);
  expect(copy.backend).toBe(src.backend);
  expect(copy.provider).toBe(src.provider);
  expect(copy.model).toBe(src.model);
  expect(copy.memory).toBe(src.memory);
  expect(copy.avatar).toBe(src.avatar);

  // persisted and listable
  const listed = await store.listAgents();
  expect(listed.map((a) => a.id).sort()).toEqual(["researcher-2@cosmos", "researcher@cosmos"]);
});

test("copyAgent snapshots private memory independently", async () => {
  await store.saveAgent(src);
  const mem = new MemoryStore(root);
  await mem.remember({ kind: "private", agentId: src.id }, { name: "n", type: "user", summary: "s", body: "original" });

  const copy = await store.copyAgent("researcher@cosmos", "researcher-2");

  // the copy has the snapshot
  const hits = await mem.recall({ kind: "private", agentId: copy.id }, "original");
  expect(hits).toHaveLength(1);

  // and it's independent: editing the copy's memory does not touch the source
  await mem.remember({ kind: "private", agentId: copy.id }, { name: "n2", type: "user", summary: "s2", body: "only-copy" });
  expect(await mem.recall({ kind: "private", agentId: src.id }, "only-copy")).toHaveLength(0);
});

test("copyAgent works when the source has no memory yet", async () => {
  await store.saveAgent(src);
  const copy = await store.copyAgent("researcher@cosmos", "researcher-3");
  expect(copy.id).toBe("researcher-3@cosmos");
  await expect(readFile(join(root, "agents", "researcher-3_cosmos", "config.json"), "utf-8")).resolves.toContain("researcher-3");
});
