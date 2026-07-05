// Cosmos-controlled workspace file I/O, exposed to agents via MCP tools (ws_write /
// ws_read / ws_list). Going through MCP means astraea's native file-write permission
// gate is never invoked (no approval prompt / no hang in the headless spawn), and
// cosmos enforces its OWN safety here: every path is confined to the team workspace.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "_");
}

export class WorkspaceStore {
  constructor(private readonly root: string) {}

  dir(session: string): string {
    return join(this.root, "teams", sanitize(session), "workspace");
  }

  /** Resolve relPath inside the workspace; throw if it escapes (path traversal guard). */
  private safePath(session: string, relPath: string): string {
    const base = this.dir(session);
    const abs = resolve(base, relPath);
    const rel = relative(base, abs);
    if (rel.startsWith("..") || (rel !== "" && resolve(base, rel) !== abs)) {
      throw new Error(`path escapes the team workspace: ${relPath}`);
    }
    return abs;
  }

  async write(session: string, relPath: string, content: string): Promise<void> {
    const abs = this.safePath(session, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf-8");
  }

  async read(session: string, relPath: string): Promise<string> {
    return readFile(this.safePath(session, relPath), "utf-8");
  }

  async list(session: string, relPath = "."): Promise<string[]> {
    const abs = this.safePath(session, relPath);
    try {
      return (await readdir(abs)).sort();
    } catch {
      return [];
    }
  }
}
