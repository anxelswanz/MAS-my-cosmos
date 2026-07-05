import { expect, test } from "bun:test";
import { ChatStore } from "./chat-store.ts";

test("append returns a sequenced message and since() filters incrementally", () => {
  const store = new ChatStore(":memory:");
  const a = store.append({ runId: "r1", author: "you", body: "hi", kind: "user" });
  const b = store.append({
    runId: "r1",
    author: "researcher",
    body: "正在做「调研」",
    kind: "agent",
    mentions: [{ name: "researcher", agentId: "researcher@cosmos" }],
  });
  expect(b.seq).toBeGreaterThan(a.seq);

  const all = store.since("r1", 0);
  expect(all.map((m) => m.body)).toEqual(["hi", "正在做「调研」"]);
  expect(all[1].mentions).toEqual([{ name: "researcher", agentId: "researcher@cosmos" }]);

  const tail = store.since("r1", a.seq);
  expect(tail).toHaveLength(1);
  expect(tail[0].seq).toBe(b.seq);
  store.close();
});

test("since() scopes messages to their run", () => {
  const store = new ChatStore(":memory:");
  store.append({ runId: "r1", author: "you", body: "one", kind: "user" });
  store.append({ runId: "r2", author: "you", body: "two", kind: "user" });
  expect(store.since("r1").map((m) => m.body)).toEqual(["one"]);
  expect(store.since("r2").map((m) => m.body)).toEqual(["two"]);
  store.close();
});
