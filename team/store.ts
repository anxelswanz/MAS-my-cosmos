// File-backed team store: registry.json + per-agent mailbox files, guarded by a
// file lock so multiple agent processes can write the same inbox concurrently.
// This is the storage backend behind the Team MCP server.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { BROADCAST, type Member, type Message, type Registry, type StructuredMessage } from "./types.ts";

export interface SendInput {
  from: string;
  to: string; // recipient name, or BROADCAST ("*")
  summary?: string;
  body: string | StructuredMessage;
}

/** Append -2, -3, ... until the name is free (Claude Code style dedup). */
function dedupeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name}-${n}`)) n++;
  return `${name}-${n}`;
}

export class TeamStore {
  constructor(private readonly root: string) {}

  private teamDir(session: string): string {
    return join(this.root, "teams", session);
  }

  private registryPath(session: string): string {
    return join(this.teamDir(session), "registry.json");
  }

  async createTeam(
    session: string,
    opts: { description?: string; leader?: string },
  ): Promise<Registry> {
    const registry: Registry = {
      name: session,
      description: opts.description ?? "",
      createdAt: Date.now(),
      leader: opts.leader ?? "",
      members: [],
    };
    await mkdir(this.teamDir(session), { recursive: true });
    await writeFile(this.registryPath(session), JSON.stringify(registry, null, 2), "utf-8");
    return registry;
  }

  async readRegistry(session: string): Promise<Registry> {
    const raw = await readFile(this.registryPath(session), "utf-8");
    return JSON.parse(raw) as Registry;
  }

  /** Like readRegistry, but returns an empty registry instead of throwing when none exists yet. */
  async readRegistrySafe(session: string): Promise<Registry> {
    try {
      return await this.readRegistry(session);
    } catch {
      return { name: session, description: "", createdAt: 0, leader: "", members: [] };
    }
  }

  private async writeRegistry(session: string, registry: Registry): Promise<void> {
    await writeFile(this.registryPath(session), JSON.stringify(registry, null, 2), "utf-8");
  }

  async addMember(
    session: string,
    member: Omit<Member, "joinedAt" | "isActive"> & Partial<Pick<Member, "joinedAt" | "isActive">>,
  ): Promise<Member> {
    const registry = await this.readRegistry(session);
    const taken = new Set(registry.members.map((m) => m.name));
    const uniqueName = dedupeName(member.name, taken);
    const teamPart = member.agentId.split("@")[1] ?? session;
    const resolved: Member = {
      ...member,
      name: uniqueName,
      agentId: `${uniqueName}@${teamPart}`,
      joinedAt: member.joinedAt ?? Date.now(),
      isActive: member.isActive ?? true,
    };
    registry.members.push(resolved);
    await this.writeRegistry(session, registry);
    return resolved;
  }

  async setMemberActive(session: string, name: string, active: boolean): Promise<void> {
    const registry = await this.readRegistry(session);
    const member = registry.members.find((m) => m.name === name);
    if (member) member.isActive = active;
    await this.writeRegistry(session, registry);
  }

  private inboxPath(session: string, name: string): string {
    return join(this.teamDir(session), "inboxes", `${name}.json`);
  }

  private async readInboxFile(session: string, name: string): Promise<Message[]> {
    try {
      return JSON.parse(await readFile(this.inboxPath(session, name), "utf-8")) as Message[];
    } catch {
      return [];
    }
  }

  /** Serialize read-modify-write of one inbox across concurrent writers (incl. other processes). */
  private async withInboxLock<T>(session: string, name: string, fn: () => Promise<T>): Promise<T> {
    const path = this.inboxPath(session, name);
    await mkdir(join(this.teamDir(session), "inboxes"), { recursive: true });
    try {
      await writeFile(path, "[]", { encoding: "utf-8", flag: "wx" });
    } catch {
      // already exists — leave its contents alone
    }
    const release = await lockfile.lock(path, {
      retries: { retries: 100, minTimeout: 5, maxTimeout: 100, factor: 1.5 },
      stale: 10_000,
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  async sendMessage(session: string, msg: SendInput): Promise<void> {
    const structured = typeof msg.body !== "string";
    if (!structured && (!msg.summary || msg.summary.trim().length === 0)) {
      throw new Error("summary is required when the message body is plain text");
    }
    if (structured && msg.to === BROADCAST) {
      throw new Error("structured control messages cannot be broadcast");
    }

    let recipients: string[];
    if (msg.to === BROADCAST) {
      const registry = await this.readRegistrySafe(session);
      recipients = registry.members.map((m) => m.name).filter((n) => n !== msg.from);
    } else {
      recipients = [msg.to];
    }

    for (const to of recipients) {
      await this.withInboxLock(session, to, async () => {
        const inbox = await this.readInboxFile(session, to);
        inbox.push({
          id: randomUUID(),
          from: msg.from,
          to,
          summary: msg.summary,
          body: msg.body,
          timestamp: Date.now(),
          read: false,
        });
        await this.writeInboxFile(session, to, inbox);
      });
    }
  }

  private async writeInboxFile(session: string, name: string, inbox: Message[]): Promise<void> {
    await mkdir(join(this.teamDir(session), "inboxes"), { recursive: true });
    await writeFile(this.inboxPath(session, name), JSON.stringify(inbox, null, 2), "utf-8");
  }

  async readInbox(session: string, name: string): Promise<Message[]> {
    return this.readInboxFile(session, name);
  }

  async markRead(session: string, name: string, ids: string[]): Promise<void> {
    await this.withInboxLock(session, name, async () => {
      const inbox = await this.readInboxFile(session, name);
      const idSet = new Set(ids);
      for (const m of inbox) if (idSet.has(m.id)) m.read = true;
      await this.writeInboxFile(session, name, inbox);
    });
  }
}
