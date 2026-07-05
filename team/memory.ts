// Cosmos-controlled memory (redesign: memory is a cosmos MCP capability, not
// prompt-redirection). The agent decides WHAT to save; cosmos code decides WHERE
// it lives and how it's recalled. Markdown + frontmatter, with a MEMORY.md index.
//   private: <root>/agents/{sanitized-id}/memory/
//   team:    <root>/teams/{session}/memory/
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type MemoryType = "user" | "feedback" | "project" | "reference";

export type MemoryScope =
  | { kind: "private"; agentId: string }
  // Team memory is keyed by the PERSISTENT team id (not a single run's session), so a
  // reusable squad's memory accumulates across every run it does. The sidecar receives this
  // id via the /mcp/{teamId}/{agent} route (see astraea-executor → mcp-server).
  | { kind: "team"; teamId: string };

export interface MemoryEntry {
  name: string;
  type: MemoryType;
  summary: string; // 5-10 word hook shown in the index
  body: string;
}

export interface MemoryHit extends MemoryEntry {
  file: string;
}

// Mirror the Rust storage sanitize(): keep [A-Za-z0-9_-], everything else -> '_'.
function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "_");
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;

function serialize(entry: MemoryEntry): string {
  return `---\nname: ${entry.name}\ntype: ${entry.type}\nsummary: ${entry.summary}\n---\n${entry.body}\n`;
}

function parse(raw: string, file: string): MemoryHit | null {
  const m = raw.match(FRONTMATTER);
  if (!m) return null;
  const head = m[1];
  const body = m[2].trim();
  const field = (k: string) => head.match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? "";
  const type = field("type") as MemoryType;
  return { file, name: field("name"), type, summary: field("summary"), body };
}

export class MemoryStore {
  constructor(private readonly root: string) {}

  memoryDir(scope: MemoryScope): string {
    return scope.kind === "private"
      ? join(this.root, "agents", sanitize(scope.agentId), "memory")
      : join(this.root, "teams", sanitize(scope.teamId), "memory");
  }

  private indexPath(scope: MemoryScope): string {
    return join(this.memoryDir(scope), "MEMORY.md");
  }

  async remember(scope: MemoryScope, entry: MemoryEntry): Promise<void> {
    const dir = this.memoryDir(scope);
    await mkdir(dir, { recursive: true });
    const file = `${sanitize(entry.name)}.md`;
    await writeFile(join(dir, file), serialize(entry), "utf-8");
    await this.upsertIndex(scope, file, entry.summary);
  }

  /** Add or replace this file's pointer line in MEMORY.md (dedupe by file). */
  private async upsertIndex(scope: MemoryScope, file: string, summary: string): Promise<void> {
    const path = this.indexPath(scope);
    let lines: string[] = [];
    try {
      lines = (await readFile(path, "utf-8")).split("\n").filter((l) => l.trim().length > 0);
    } catch {
      lines = ["# Memory Index"];
    }
    if (!lines[0]?.startsWith("#")) lines.unshift("# Memory Index");
    const pointer = `- [${file.replace(/\.md$/, "")}](${file}) — ${summary}`;
    const idx = lines.findIndex((l) => l.includes(`(${file})`));
    if (idx >= 0) lines[idx] = pointer;
    else lines.push(pointer);
    await writeFile(path, lines.join("\n") + "\n", "utf-8");
  }

  /** MEMORY.md contents, or "" when there is no memory yet. */
  async readIndex(scope: MemoryScope): Promise<string> {
    try {
      return await readFile(this.indexPath(scope), "utf-8");
    } catch {
      return "";
    }
  }

  /** Keyword recall: score entries by how many query terms appear; drop non-matches. */
  async recall(scope: MemoryScope, query: string): Promise<MemoryHit[]> {
    const dir = this.memoryDir(scope);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".md") && f !== "MEMORY.md");
    } catch {
      return [];
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored: Array<{ hit: MemoryHit; score: number }> = [];
    for (const f of files) {
      const parsed = parse(await readFile(join(dir, f), "utf-8"), f);
      if (!parsed) continue;
      const hay = `${parsed.name} ${parsed.summary} ${parsed.body}`.toLowerCase();
      const score = terms.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
      if (score > 0) scored.push({ hit: parsed, score });
    }
    return scored.sort((a, b) => b.score - a.score).map((s) => s.hit);
  }
}
