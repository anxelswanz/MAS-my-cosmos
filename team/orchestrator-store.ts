import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TeamRun } from "./orchestration-types.ts";

export class OrchestratorStore {
  constructor(private readonly root: string) {}

  async saveRun(run: TeamRun): Promise<void> {
    const dir = this.runsDir(run.team.id);
    await mkdir(dir, { recursive: true });
    const destination = join(dir, `${safeName(run.id)}.json`);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(run, null, 2), "utf-8");
    await rename(temporary, destination);
  }

  async readRun(teamId: string, runId: string): Promise<TeamRun> {
    const raw = await readFile(join(this.runsDir(teamId), `${safeName(runId)}.json`), "utf-8");
    return JSON.parse(raw) as TeamRun;
  }

  /** Permanently delete a run's persisted record. Best-effort: a missing file is not an error
   *  (the run may have only ever lived in memory). */
  async deleteRun(teamId: string, runId: string): Promise<void> {
    await rm(join(this.runsDir(teamId), `${safeName(runId)}.json`), { force: true });
  }

  async loadRuns(): Promise<TeamRun[]> {
    const teamsDir = join(this.root, "teams");
    const teamDirectories = await listDirectories(teamsDir);
    const runs: TeamRun[] = [];
    for (const teamDirectory of teamDirectories) {
      const dir = join(teamsDir, teamDirectory, "runs");
      for (const file of await listJsonFiles(dir)) {
        runs.push(JSON.parse(await readFile(join(dir, file), "utf-8")) as TeamRun);
      }
    }
    return runs;
  }

  private runsDir(teamId: string): string {
    return join(this.root, "teams", safeName(teamId), "runs");
  }
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

async function listDirectories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function listJsonFiles(path: string): Promise<string[]> {
  try {
    return (await readdir(path))
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}
