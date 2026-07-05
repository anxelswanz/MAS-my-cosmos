import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "./orchestrator.ts";
import { OrchestratorStore } from "./orchestrator-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mycosmos-orchestrator-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("saveRun and readRun round-trip a team run", async () => {
  const store = new OrchestratorStore(root);
  const orchestrator = new Orchestrator();
  const run = orchestrator.createRun("team-a");
  orchestrator.transition(run.id, "planning");

  await store.saveRun(orchestrator.getRun(run.id));

  expect(await store.readRun("team-a", run.id)).toEqual(orchestrator.getRun(run.id));
});

test("loadRuns restores runs from every team", async () => {
  const store = new OrchestratorStore(root);
  const orchestrator = new Orchestrator();
  const first = orchestrator.createRun("team-a");
  const second = orchestrator.createRun("team-b");

  await store.saveRun(first);
  await store.saveRun(second);

  const loaded = await store.loadRuns();
  expect(loaded.map((run) => run.team.id).sort()).toEqual(["team-a", "team-b"]);
});
