import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceStore } from "./workspace.ts";

let root: string;
let ws: WorkspaceStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-ws-"));
  ws = new WorkspaceStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("workspace dir is under teams/{session}/workspace", () => {
  expect(ws.dir("cosmos")).toBe(join(root, "teams", "cosmos", "workspace"));
});

test("write then read round-trips a file", async () => {
  await ws.write("cosmos", "src/hello.txt", "hi there");
  expect(await ws.read("cosmos", "src/hello.txt")).toBe("hi there");
});

test("list returns files in the workspace", async () => {
  await ws.write("cosmos", "a.txt", "1");
  await ws.write("cosmos", "sub/b.txt", "2");
  expect((await ws.list("cosmos")).sort()).toEqual(["a.txt", "sub"]);
  expect(await ws.list("cosmos", "sub")).toEqual(["b.txt"]);
});

test("path escaping the workspace is rejected", async () => {
  await expect(ws.write("cosmos", "../../etc/evil", "x")).rejects.toThrow(/workspace/);
  await expect(ws.read("cosmos", "../../../etc/passwd")).rejects.toThrow(/workspace/);
});
