import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { spawnNdjsonCli } from "./cli-spawn.ts";

test("feeds stdin to the child and parses NDJSON lines from stdout", async () => {
  const result = await spawnNdjsonCli({
    command: "sh",
    args: ["-c", 'read line; echo "{\\"got\\":\\"$line\\"}"; echo \'{"done":true}\''],
    cwd: tmpdir(),
    env: {},
    stdin: "hello-from-stdin\n",
  });

  expect(result.exitCode).toBe(0);
  expect(result.events).toEqual([{ got: "hello-from-stdin" }, { done: true }]);
});

test("ignores non-JSON lines interleaved in stdout", async () => {
  const result = await spawnNdjsonCli({
    command: "sh",
    args: ["-c", "echo 'not json'; echo '{\"ok\":true}'; echo 'trailing chatter'"],
    cwd: tmpdir(),
    env: {},
  });

  expect(result.events).toEqual([{ ok: true }]);
  expect(result.stdout).toContain("not json");
});

test("resolves with the exit code and stderr text on a non-zero exit", async () => {
  const result = await spawnNdjsonCli({
    command: "sh",
    args: ["-c", "echo 'boom' 1>&2; exit 7"],
    cwd: tmpdir(),
    env: {},
  });

  expect(result.exitCode).toBe(7);
  expect(result.stderr).toContain("boom");
});

test("kills the child when the abort signal fires, instead of waiting out a long sleep", async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 30);

  const result = await spawnNdjsonCli({
    command: "sh",
    args: ["-c", "sleep 5"],
    cwd: tmpdir(),
    env: {},
    signal: controller.signal,
    killGraceMs: 30,
  });

  expect(Date.now() - started).toBeLessThan(2000);
  expect(result.exitCode).not.toBe(0);
});

test("kills the child after timeoutMs elapses with no output", async () => {
  const started = Date.now();

  const result = await spawnNdjsonCli({
    command: "sh",
    args: ["-c", "sleep 5"],
    cwd: tmpdir(),
    env: {},
    timeoutMs: 30,
    killGraceMs: 30,
  });

  expect(Date.now() - started).toBeLessThan(2000);
  expect(result.exitCode).not.toBe(0);
});
