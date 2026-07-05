// Chat-room store — the persistent transcript behind the Team Activity "Chat Room" view.
// Unlike the Activity event stream (in-memory, lost on restart), chat messages are durable:
// they carry the user's dispatch/handoff intents and the agents' status replies, so they must
// survive a reload. Backed by bun:sqlite (the sidecar runs on bun — zero extra deps).
//
// One row per message; `seq` is a global autoincrement so the frontend can poll incrementally
// with `?since=<seq>` exactly like /control/events does.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

// Where a chat line came from / what it is. `user` = the human; `agent` = a live status reply
// authored on an agent's behalf; `system` = the Orchestrator narrating a dispatch/handoff.
export type ChatKind = "user" | "agent" | "system";

export interface ChatMention {
  name: string;
  agentId: string;
}

export interface ChatMessage {
  seq: number;
  id: string;
  teamId: string; // the team whose Group Chat this belongs to ("" for legacy run-only rows)
  runId: string; // the run that produced it, if any ("" for team chat with no active run)
  author: string; // "you" for the human, else an agent name
  mentions: ChatMention[];
  body: string;
  kind: ChatKind;
  createdAt: number;
}

export interface AppendChatInput {
  teamId?: string;
  runId?: string;
  author: string;
  body: string;
  kind: ChatKind;
  mentions?: ChatMention[];
}

interface ChatRow {
  seq: number;
  id: string;
  team_id: string;
  run_id: string;
  author: string;
  mentions: string;
  body: string;
  kind: string;
  created_at: number;
}

export class ChatStore {
  private readonly db: Database;

  /** `path` is a sqlite file (e.g. ~/.my-cosmos/chat.db) or ":memory:" for tests. */
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        id         TEXT NOT NULL,
        run_id     TEXT NOT NULL,
        author     TEXT NOT NULL,
        mentions   TEXT NOT NULL DEFAULT '[]',
        body       TEXT NOT NULL,
        kind       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    // Migration: Group Chat is now anchored to a Team, not a run. Add team_id to any pre-existing
    // DB (idempotent — ALTER throws "duplicate column" once it's already there, which we swallow).
    try {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN team_id TEXT NOT NULL DEFAULT '';");
    } catch {
      /* column already exists */
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_chat_run_seq ON chat_messages (run_id, seq);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_chat_team_seq ON chat_messages (team_id, seq);");
  }

  append(input: AppendChatInput): ChatMessage {
    const id = randomUUID();
    const createdAt = Date.now();
    const mentions = input.mentions ?? [];
    const row = this.db
      .query<ChatRow, [string, string, string, string, string, string, string, number]>(
        `INSERT INTO chat_messages (id, team_id, run_id, author, mentions, body, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(id, input.teamId ?? "", input.runId ?? "", input.author, JSON.stringify(mentions), input.body, input.kind, createdAt);
    return toMessage(row!);
  }

  /** Messages for a run with seq strictly greater than `since` (0 = all), oldest first. */
  since(runId: string, since = 0): ChatMessage[] {
    const rows = this.db
      .query<ChatRow, [string, number]>(
        "SELECT * FROM chat_messages WHERE run_id = ? AND seq > ? ORDER BY seq ASC",
      )
      .all(runId, since);
    return rows.map(toMessage);
  }

  /** A whole team's Group Chat (across all its runs), seq > `since`, oldest first. */
  sinceTeam(teamId: string, since = 0): ChatMessage[] {
    const rows = this.db
      .query<ChatRow, [string, number]>(
        "SELECT * FROM chat_messages WHERE team_id = ? AND seq > ? ORDER BY seq ASC",
      )
      .all(teamId, since);
    return rows.map(toMessage);
  }

  close(): void {
    this.db.close();
  }
}

function toMessage(row: ChatRow): ChatMessage {
  let mentions: ChatMention[] = [];
  try {
    mentions = JSON.parse(row.mentions) as ChatMention[];
  } catch {
    /* corrupt row → no mentions */
  }
  return {
    seq: row.seq,
    id: row.id,
    teamId: row.team_id ?? "",
    runId: row.run_id,
    author: row.author,
    mentions,
    body: row.body,
    kind: row.kind as ChatKind,
    createdAt: row.created_at,
  };
}
