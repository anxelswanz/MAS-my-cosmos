// Agent registry (TS side, mirrors the Rust storage layout: each agent is a FOLDER
// ~/.my-cosmos/agents/{id}/ with config.json + SOUL/MEMORY/EXPERIENCE.md + memory/).
// Used by the Orchestrator to recruit/create teammates. "Copy as new role instance"
// (Q10): only name + deterministic id change; everything else inherited; private memory
// is copied as an INDEPENDENT snapshot (evolves separately); the API key is NOT copied
// (the new agent reuses the same provider credential by convention, no plaintext copy).
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Agent {
  id: string; // name@team
  name: string;
  team: string;
  avatar: string;
  backend: string;
  provider: string;
  model: string;
  personality: string;
  memory: string;
  x: number;
  y: number;
}

// Must match the Rust storage sanitize(): keep [A-Za-z0-9_-], everything else -> '_'.
function sanitize(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "_");
}

export class AgentStore {
  constructor(private readonly root: string) {}

  private agentsDir(): string {
    return join(this.root, "agents");
  }

  private agentDir(id: string): string {
    return join(this.agentsDir(), sanitize(id));
  }

  private agentPath(id: string): string {
    return join(this.agentDir(id), "config.json");
  }

  private memoryDir(id: string): string {
    return join(this.agentDir(id), "memory");
  }

  async readAgent(id: string): Promise<Agent> {
    return JSON.parse(await readFile(this.agentPath(id), "utf-8")) as Agent;
  }

  async listAgents(): Promise<Agent[]> {
    let entries: string[];
    try {
      entries = await readdir(this.agentsDir());
    } catch {
      return [];
    }
    const agents: Agent[] = [];
    for (const name of entries) {
      try {
        agents.push(JSON.parse(await readFile(join(this.agentsDir(), name, "config.json"), "utf-8")) as Agent);
      } catch {
        /* not an agent folder / corrupt config — skip */
      }
    }
    return agents;
  }

  async saveAgent(agent: Agent): Promise<void> {
    await mkdir(this.agentDir(agent.id), { recursive: true });
    await writeFile(this.agentPath(agent.id), JSON.stringify(agent, null, 2), "utf-8");
  }

  /** An agent's identity doc (soul/memory/experience.md), or "" when absent. */
  async readDoc(id: string, doc: "soul" | "memory" | "experience"): Promise<string> {
    const file = { soul: "SOUL.md", memory: "MEMORY.md", experience: "EXPERIENCE.md" }[doc];
    try {
      return await readFile(join(this.agentDir(id), file), "utf-8");
    } catch {
      return "";
    }
  }

  /** Append text to an agent's identity doc (creates the file/dir if absent). Used to accumulate
   *  EXPERIENCE.md entries after each run — transferable lessons only, never project facts. */
  async appendDoc(id: string, doc: "soul" | "memory" | "experience", text: string): Promise<void> {
    const file = { soul: "SOUL.md", memory: "MEMORY.md", experience: "EXPERIENCE.md" }[doc];
    await mkdir(this.agentDir(id), { recursive: true });
    const prev = await this.readDoc(id, doc);
    const sep = prev.trim() ? "\n\n" : "";
    await writeFile(join(this.agentDir(id), file), prev + sep + text.trim() + "\n", "utf-8");
  }

  /**
   * Copy an existing agent into a new role instance (Q10). Inherits every config field;
   * only name + id change. Private memory is snapshotted independently. No API key copy.
   */
  async copyAgent(sourceId: string, newName: string): Promise<Agent> {
    const src = await this.readAgent(sourceId);
    const copy: Agent = {
      ...src,
      id: `${newName}@${src.team}`,
      name: newName,
      x: src.x + 40,
      y: src.y + 40,
    };
    await this.saveAgent(copy);
    // Independent memory snapshot: copy the source's private memory tree, if any.
    try {
      await cp(this.memoryDir(sourceId), this.memoryDir(copy.id), { recursive: true });
    } catch {
      /* source may have no memory yet — fine */
    }
    return copy;
  }
}
