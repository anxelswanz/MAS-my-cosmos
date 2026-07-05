// Teams — the right sidebar for first-class squads (Doc §A). Teams are now created explicitly
// (here or by box-selecting on the canvas); an agent lives in exactly one team. Each card shows
// members (Leader marked), lets you rename, add/remove members, reassign the Leader, peek at team
// memory, or delete the team. "召至画布" stays as the current dispatch bridge until the canvas
// always-on rework (P3).
import { useEffect, useMemo, useState } from "react";
import { Avatar } from "../lib/Avatar";
import { readTeamMemory } from "../lib/api";
import type { Agent, Team } from "../types";

interface Props {
  open: boolean;
  teams: Team[];
  agents: Agent[];
  agentsById: Map<string, Agent>;
  activeTeamId: string | null; // the team whose Group Chat is currently focused (highlight)
  onRename: (team: Team, name: string) => void;
  onDelete: (id: string) => void;
  onCreate: (name: string, memberIds: string[]) => void;
  onAddMember: (teamId: string, agentId: string) => void;
  onRemoveMember: (teamId: string, agentId: string) => void;
  onSetLeader: (teamId: string, agentId: string) => void;
  onOpenChat: (team: Team) => void;
  onClose: () => void;
}

export function TeamsPanel({
  open,
  teams,
  agents,
  agentsById,
  activeTeamId,
  onRename,
  onDelete,
  onCreate,
  onAddMember,
  onRemoveMember,
  onSetLeader,
  onOpenChat,
  onClose,
}: Props) {
  const [creating, setCreating] = useState(false);

  // An agent lives in one team → the pool of addable agents is everyone not already on a team.
  const ownedIds = useMemo(() => new Set(teams.flatMap((t) => t.memberIds)), [teams]);
  const freeAgents = useMemo(() => agents.filter((a) => !ownedIds.has(a.id)), [agents, ownedIds]);

  return (
    <aside
      className={`fixed inset-y-0 right-0 z-50 flex w-[336px] flex-col border-l border-cosmos-line bg-cosmos-panel shadow-popup transition-transform duration-200 ${
        open ? "translate-x-0" : "translate-x-full"
      }`}
    >
      <header className="flex items-center justify-between border-b border-cosmos-line px-4 py-3">
        <div>
          <h2 className="text-sm font-bold tracking-tight text-cosmos-ink">Teams</h2>
          <p className="text-[11px] text-cosmos-muted">{teams.length} 支队伍 · 一个 agent 只能在一个队</p>
        </div>
        <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">
          ✕
        </button>
      </header>

      <div className="border-b border-cosmos-line px-3 py-2">
        {creating ? (
          <CreateTeamForm
            freeAgents={freeAgents}
            onCancel={() => setCreating(false)}
            onCreate={(name, ids) => {
              onCreate(name, ids);
              setCreating(false);
            }}
          />
        ) : (
          <button
            onClick={() => setCreating(true)}
            className="w-full rounded-lg border border-dashed border-cosmos-line py-2 text-xs font-semibold text-cosmos-muted transition hover:border-cosmos-accent hover:text-cosmos-accent"
          >
            ＋ 新建队伍
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {teams.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs leading-relaxed text-cosmos-muted">
            还没有队伍 —— 用上面的「新建队伍」勾选成员，或在画布上框选 agent 组队。
          </p>
        ) : (
          <ul className="space-y-2.5">
            {teams.map((t) => (
              <TeamCard
                key={t.id}
                team={t}
                agentsById={agentsById}
                freeAgents={freeAgents}
                active={t.id === activeTeamId}
                onOpenChat={() => onOpenChat(t)}
                onRename={(name) => onRename(t, name)}
                onDelete={() => onDelete(t.id)}
                onAddMember={(agentId) => onAddMember(t.id, agentId)}
                onRemoveMember={(agentId) => onRemoveMember(t.id, agentId)}
                onSetLeader={(agentId) => onSetLeader(t.id, agentId)}
              />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

function CreateTeamForm({
  freeAgents,
  onCreate,
  onCancel,
}: {
  freeAgents: Agent[];
  onCreate: (name: string, memberIds: string[]) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  return (
    <div className="rounded-lg border border-cosmos-line bg-cosmos-surface p-2.5">
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="队伍名字"
        className="mb-2 w-full rounded-md border border-cosmos-line bg-cosmos-bg px-2 py-1.5 text-sm text-cosmos-ink outline-none focus:border-cosmos-accent"
      />
      <p className="mb-1 text-[10px] text-cosmos-muted">勾选成员（只列出没有队伍的 agent，第一个默认队长）</p>
      <div className="mb-2 max-h-40 space-y-0.5 overflow-y-auto">
        {freeAgents.length === 0 ? (
          <p className="py-2 text-center text-[11px] text-cosmos-muted">没有空闲 agent — 先在 Managed Agents 新建</p>
        ) : (
          freeAgents.map((a) => (
            <label
              key={a.id}
              className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 hover:bg-cosmos-panel"
            >
              <input type="checkbox" checked={picked.has(a.id)} onChange={() => toggle(a.id)} />
              <Avatar avatar={a.avatar} identity={a.id} size={18} />
              <span className="truncate text-xs text-cosmos-ink">{a.name}</span>
            </label>
          ))
        )}
      </div>
      <div className="flex justify-end gap-1.5">
        <button
          onClick={onCancel}
          className="rounded-md border border-cosmos-line px-2.5 py-1 text-xs text-cosmos-ink transition hover:bg-cosmos-panel"
        >
          取消
        </button>
        <button
          disabled={picked.size === 0}
          onClick={() => onCreate(name.trim() || "新队伍", [...picked])}
          className="rounded-md bg-cosmos-accent px-2.5 py-1 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          创建（{picked.size}）
        </button>
      </div>
    </div>
  );
}

function TeamCard({
  team,
  agentsById,
  freeAgents,
  active,
  onOpenChat,
  onRename,
  onDelete,
  onAddMember,
  onRemoveMember,
  onSetLeader,
}: {
  team: Team;
  agentsById: Map<string, Agent>;
  freeAgents: Agent[];
  active: boolean;
  onOpenChat: () => void;
  onRename: (name: string) => void;
  onDelete: () => void;
  onAddMember: (agentId: string) => void;
  onRemoveMember: (agentId: string) => void;
  onSetLeader: (agentId: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(team.name);
  const [showMemory, setShowMemory] = useState(false);
  const [memory, setMemory] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const leaderId = team.leadAgentId ?? team.memberIds[0];

  useEffect(() => {
    if (!showMemory) return;
    let alive = true;
    readTeamMemory(team.id)
      .then((m) => alive && setMemory(m))
      .catch(() => alive && setMemory(""));
    return () => {
      alive = false;
    };
  }, [showMemory, team.id]);

  function commitName() {
    const name = draft.trim();
    setEditing(false);
    if (name && name !== team.name) onRename(name);
    else setDraft(team.name);
  }

  return (
    <li
      className={`rounded-xl border bg-cosmos-panel p-3 transition ${
        active ? "border-cosmos-accent" : "border-cosmos-line hover:border-cosmos-accent/40"
      }`}
    >
      <div className="mb-2 flex items-center gap-2">
        {editing ? (
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitName();
              if (e.key === "Escape") {
                setDraft(team.name);
                setEditing(false);
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-cosmos-accent bg-cosmos-bg px-1.5 py-0.5 text-sm font-semibold text-cosmos-ink outline-none"
          />
        ) : (
          <button
            onClick={() => {
              setDraft(team.name);
              setEditing(true);
            }}
            className="min-w-0 flex-1 truncate text-left text-sm font-semibold text-cosmos-ink hover:text-cosmos-accent"
            title="点击改名"
          >
            {team.name}
          </button>
        )}
        <span className="shrink-0 text-[10px] text-cosmos-muted">{team.memberIds.length} 人</span>
      </div>

      {/* Member rows: Leader marked with 👑; hover reveals set-leader / remove. */}
      <ul className="mb-2 space-y-0.5">
        {team.memberIds.map((id) => {
          const agent = agentsById.get(id);
          const isLeader = id === leaderId;
          return (
            <li key={id} className="group flex items-center gap-2 rounded-md px-1 py-0.5 hover:bg-cosmos-surface">
              <Avatar avatar={agent?.avatar} identity={id} size={18} />
              <span className="min-w-0 flex-1 truncate text-xs text-cosmos-ink">
                {agent?.name ?? id.split("@")[0]}
                {!agent && <span className="text-cosmos-wait"> （已移除）</span>}
              </span>
              {isLeader ? (
                <span className="shrink-0 text-[10px] text-cosmos-lilac" title="队长">👑 队长</span>
              ) : (
                <button
                  onClick={() => onSetLeader(id)}
                  className="shrink-0 text-[10px] text-cosmos-muted opacity-0 transition hover:text-cosmos-accent group-hover:opacity-100"
                  title="设为队长"
                >
                  设为队长
                </button>
              )}
              <button
                onClick={() => onRemoveMember(id)}
                className="shrink-0 text-[11px] leading-none text-cosmos-muted opacity-0 transition hover:text-cosmos-error group-hover:opacity-100"
                title={isLeader ? "移除队长需先指定新队长" : "移出队伍"}
              >
                ✕
              </button>
            </li>
          );
        })}
      </ul>

      {/* Add member — only team-less agents are addable (one agent → one team). */}
      {adding ? (
        <div className="mb-2 max-h-32 space-y-0.5 overflow-y-auto rounded-lg border border-cosmos-line bg-cosmos-bg p-1.5">
          {freeAgents.length === 0 ? (
            <p className="py-1 text-center text-[10px] text-cosmos-muted">没有空闲 agent</p>
          ) : (
            freeAgents.map((a) => (
              <button
                key={a.id}
                onClick={() => {
                  onAddMember(a.id);
                  setAdding(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-cosmos-surface"
              >
                <Avatar avatar={a.avatar} identity={a.id} size={16} />
                <span className="truncate text-[11px] text-cosmos-ink">{a.name}</span>
              </button>
            ))
          )}
        </div>
      ) : (
        <button
          onClick={() => setAdding(true)}
          className="mb-2 w-full rounded-md border border-dashed border-cosmos-line py-1 text-[10px] text-cosmos-muted transition hover:border-cosmos-accent hover:text-cosmos-accent"
        >
          ＋ 添加成员
        </button>
      )}

      <div className="flex items-center gap-1.5">
        <button
          onClick={onOpenChat}
          className="flex-1 rounded-lg bg-cosmos-accent px-2 py-1.5 text-xs font-semibold text-white transition hover:opacity-90"
          title="打开这支队伍的 Group Chat（并把画布定位到它）"
        >
          💬 Group Chat
        </button>
        <button
          onClick={() => setShowMemory((s) => !s)}
          className="rounded-lg border border-cosmos-line px-2 py-1.5 text-xs text-cosmos-ink transition hover:bg-cosmos-surface"
          title="团队记忆"
        >
          记忆
        </button>
        <button
          onClick={onDelete}
          className="rounded-lg border border-cosmos-line px-2 py-1.5 text-xs text-cosmos-muted transition hover:border-cosmos-error hover:text-cosmos-error"
          title="解散队伍（连团队记忆一并删）"
        >
          解散
        </button>
      </div>

      {showMemory && (
        <div className="mt-2 max-h-40 overflow-y-auto rounded-lg border border-cosmos-line bg-cosmos-bg px-2.5 py-2">
          {memory === null ? (
            <p className="text-[11px] text-cosmos-muted">加载中…</p>
          ) : memory.trim() ? (
            <pre className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-cosmos-ink">
              {memory}
            </pre>
          ) : (
            <p className="text-[11px] text-cosmos-muted">这支队伍还没有团队记忆</p>
          )}
        </div>
      )}
    </li>
  );
}
