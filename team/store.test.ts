import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROADCAST } from "./types.ts";
import { TeamStore } from "./store.ts";

async function team3(store: TeamStore) {
  await store.createTeam("s", {});
  await store.addMember("s", { agentId: "lead@s", name: "lead", agentType: "leader", prompt: "p" });
  await store.addMember("s", { agentId: "a@s", name: "a", agentType: "worker", prompt: "p" });
  await store.addMember("s", { agentId: "b@s", name: "b", agentType: "worker", prompt: "p" });
}

let root: string;
let store: TeamStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-team-"));
  store = new TeamStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("createTeam then readRegistry returns the created team", async () => {
  const created = await store.createTeam("create-auth", { description: "创建登录鉴权" });
  expect(created.name).toBe("create-auth");
  expect(created.description).toBe("创建登录鉴权");
  expect(created.leader).toBe("");
  expect(created.members).toEqual([]);
  expect(created.createdAt).toBeGreaterThan(0);

  const read = await store.readRegistry("create-auth");
  expect(read).toEqual(created);
});

test("readRegistrySafe returns an empty registry when none exists", async () => {
  const reg = await store.readRegistrySafe("ghost");
  expect(reg.name).toBe("ghost");
  expect(reg.members).toEqual([]);
  expect(reg.leader).toBe("");
});

test("broadcast with no registry yet is a no-op, not an error", async () => {
  // an agent may connect and broadcast before any team registry exists
  await store.sendMessage("fresh", { from: "lead", to: "*", summary: "hi", body: "anyone?" });
  expect(await store.readInbox("fresh", "lead")).toHaveLength(0);
});

test("addMember appends to the registry with sane defaults", async () => {
  await store.createTeam("s", {});
  const m = await store.addMember("s", {
    agentId: "lead@s",
    name: "lead",
    agentType: "leader",
    prompt: "创建登录鉴权框架",
  });
  expect(m.isActive).toBe(true);
  expect(m.joinedAt).toBeGreaterThan(0);

  const reg = await store.readRegistry("s");
  expect(reg.members.map((x) => x.name)).toEqual(["lead"]);
});

test("addMember dedups a duplicate name and rewrites its agentId", async () => {
  await store.createTeam("s", {});
  await store.addMember("s", { agentId: "researcher@s", name: "researcher", agentType: "researcher", prompt: "p" });
  const second = await store.addMember("s", { agentId: "researcher@s", name: "researcher", agentType: "researcher", prompt: "p" });

  expect(second.name).toBe("researcher-2");
  expect(second.agentId).toBe("researcher-2@s");

  const reg = await store.readRegistry("s");
  expect(reg.members.map((x) => x.name)).toEqual(["researcher", "researcher-2"]);
});

test("sendMessage delivers a text message to the recipient's inbox, unread", async () => {
  await team3(store);
  await store.sendMessage("s", { from: "lead", to: "a", summary: "查文档", body: "去查登录鉴权文档" });

  const inbox = await store.readInbox("s", "a");
  expect(inbox).toHaveLength(1);
  expect(inbox[0].from).toBe("lead");
  expect(inbox[0].body).toBe("去查登录鉴权文档");
  expect(inbox[0].summary).toBe("查文档");
  expect(inbox[0].read).toBe(false);
  expect(inbox[0].id).toBeString();

  // not delivered to others
  expect(await store.readInbox("s", "b")).toHaveLength(0);
});

test("sendMessage rejects a plain-text message without a summary", async () => {
  await team3(store);
  await expect(
    store.sendMessage("s", { from: "lead", to: "a", body: "no summary here" }),
  ).rejects.toThrow(/summary/);
});

test("structured control messages need no summary and cannot broadcast", async () => {
  await team3(store);
  // structured to a single recipient: ok, no summary
  await store.sendMessage("s", {
    from: "lead",
    to: "a",
    body: { type: "shutdown_request", requestId: "r1", reason: "done" },
  });
  const inbox = await store.readInbox("s", "a");
  expect(inbox[0].body).toEqual({ type: "shutdown_request", requestId: "r1", reason: "done" });

  // structured broadcast: rejected
  await expect(
    store.sendMessage("s", { from: "lead", to: BROADCAST, body: { type: "shutdown_request", requestId: "r2" } }),
  ).rejects.toThrow(/broadcast/i);
});

test("broadcast delivers to every member except the sender", async () => {
  await team3(store);
  await store.sendMessage("s", { from: "lead", to: BROADCAST, summary: "开工", body: "全体开始" });

  expect(await store.readInbox("s", "a")).toHaveLength(1);
  expect(await store.readInbox("s", "b")).toHaveLength(1);
  expect(await store.readInbox("s", "lead")).toHaveLength(0);
});

test("markRead flips messages to read", async () => {
  await team3(store);
  await store.sendMessage("s", { from: "lead", to: "a", summary: "s", body: "hi" });
  const [msg] = await store.readInbox("s", "a");
  await store.markRead("s", "a", [msg.id]);
  const after = await store.readInbox("s", "a");
  expect(after[0].read).toBe(true);
});

test("concurrent sends to the same inbox do not lose messages", async () => {
  await team3(store);
  const N = 25;
  await Promise.all(
    Array.from({ length: N }, (_, i) =>
      store.sendMessage("s", { from: "lead", to: "a", summary: "s", body: `m${i}` }),
    ),
  );
  const inbox = await store.readInbox("s", "a");
  expect(inbox).toHaveLength(N);
});

test("setMemberActive marks a member idle", async () => {
  await team3(store);
  await store.setMemberActive("s", "a", false);
  const reg = await store.readRegistry("s");
  expect(reg.members.find((m) => m.name === "a")?.isActive).toBe(false);
});
