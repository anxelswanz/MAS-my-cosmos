import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, type MemoryScope } from "./memory.ts";

let root: string;
let mem: MemoryStore;
const priv: MemoryScope = { kind: "private", agentId: "researcher@cosmos" };
const team: MemoryScope = { kind: "team", teamId: "cosmos" };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-mem-"));
  mem = new MemoryStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("private memory lands under ~/.my-cosmos/agents/{id}/memory", () => {
  expect(mem.memoryDir(priv)).toBe(join(root, "agents", "researcher_cosmos", "memory"));
  expect(mem.memoryDir(team)).toBe(join(root, "teams", "cosmos", "memory"));
});

test("remember writes a frontmatter .md and an index line", async () => {
  await mem.remember(priv, { name: "user role", type: "user", summary: "用户是资深后端", body: "十年 Go 经验，前端新手" });

  const index = await mem.readIndex(priv);
  expect(index).toContain("user_role.md");
  expect(index).toContain("用户是资深后端");

  const hits = await mem.recall(priv, "Go");
  expect(hits).toHaveLength(1);
  expect(hits[0].type).toBe("user");
  expect(hits[0].body).toContain("十年 Go");
});

test("remember with the same name updates instead of duplicating", async () => {
  await mem.remember(priv, { name: "user role", type: "user", summary: "s1", body: "old" });
  await mem.remember(priv, { name: "user role", type: "user", summary: "s2", body: "new body" });

  const hits = await mem.recall(priv, "body");
  expect(hits).toHaveLength(1);
  expect(hits[0].body).toContain("new body");

  // index has exactly one line for this file
  const index = await mem.readIndex(priv);
  const lines = index.split("\n").filter((l) => l.includes("user_role.md"));
  expect(lines).toHaveLength(1);
  expect(index).toContain("s2");
});

test("recall keyword-matches and excludes non-matches", async () => {
  await mem.remember(priv, { name: "a", type: "project", summary: "auth", body: "登录鉴权用 JWT" });
  await mem.remember(priv, { name: "b", type: "project", summary: "ui", body: "画布用 React Flow" });

  const hits = await mem.recall(priv, "JWT 鉴权");
  expect(hits.map((h) => h.name)).toEqual(["a"]);
});

test("private and team memory are separate stores", async () => {
  await mem.remember(priv, { name: "x", type: "reference", summary: "p", body: "private note" });
  expect(await mem.recall(team, "private")).toHaveLength(0);
  expect(await mem.readIndex(team)).toBe("");
});
