// Team Activity Dock — a single bottom-docked Group Chat per team (Doc §E: Timeline 与 Chat Room
// 合并为一个窗口). The Orchestrator's activity feed (task lifecycle + agent comms) now flows into
// the chat stream as Worklog lines, so there's one window, not two. Resizable like an IDE dock.
import { useMemo, useState } from "react";
import { type TeamChatSnapshot } from "../lib/orchestration";
import { ChatRoom } from "./ChatRoom";
import type { Team } from "../types";

export function ActivityDock({
  onClose,
  runId,
  agents,
  teams,
  activeRunTeamId,
  focusedTeamId,
  onFocusTeam,
  runBusy,
  onDispatched,
  onBootstrap,
}: {
  onClose: () => void;
  runId: string | null;
  agents: { id: string; name: string }[];
  teams: Team[];
  activeRunTeamId: string | null; // the team of the active run (for defaulting the focused team)
  focusedTeamId: string | null; // controlled by App so the Teams panel can open a team's chat
  onFocusTeam: (id: string | null) => void;
  runBusy: boolean; // the active run has a task executing right now
  // A Group Chat @request that dispatched a task → attach the canvas to that run.
  onDispatched: (runId: string) => void;
  // Dispatch from a bare @mention when there's no active run yet (empty-canvas → 直接开干).
  onBootstrap: (body: string, mentions: { name: string; agentId: string }[]) => Promise<void>;
}) {
  const [height, setHeight] = useState(220); // px; draggable like an IDE bottom dock
  const [hideWorklog, setHideWorklog] = useState(false);

  // Resolve the focused team into the snapshot the Group Chat needs (member names + Leader).
  const nameOfAgent = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const focusedTeam = useMemo<TeamChatSnapshot | null>(() => {
    const t = teams.find((x) => x.id === focusedTeamId);
    if (!t) return null;
    return {
      id: t.id,
      name: t.name,
      leaderId: t.leadAgentId ?? t.memberIds[0] ?? "",
      members: t.memberIds.map((id) => ({ agentId: id, name: nameOfAgent.get(id) ?? id.split("@")[0] })),
    };
  }, [teams, focusedTeamId, nameOfAgent]);
  // Send routes to the active run only when that run belongs to the focused team.
  const chatRunId = focusedTeamId && focusedTeamId === activeRunTeamId ? runId : null;

  // Drag the top edge up/down to resize. Tracks the pointer directly so it stays smooth even
  // when the cursor moves over the canvas/webview.
  function onResizeStart(e: React.PointerEvent) {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;
    const onMove = (ev: PointerEvent) => {
      setHeight(Math.min(Math.max(startH + (startY - ev.clientY), 120), window.innerHeight - 120));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return (
    <div className="flex flex-col border-t border-cosmos-line bg-cosmos-panel" style={{ height }}>
      <div
        onPointerDown={onResizeStart}
        className="group flex h-2 shrink-0 cursor-ns-resize items-center justify-center hover:bg-cosmos-bg"
        title="拖动调整高度"
      >
        <div className="h-0.5 w-8 rounded-full bg-cosmos-line group-hover:bg-cosmos-muted" />
      </div>
      <header className="flex items-center justify-between border-b border-cosmos-line px-4 py-2">
        <div className="flex items-center gap-2.5">
          <span className="text-sm font-semibold text-cosmos-ink">💬 Group Chat</span>
          {teams.length > 0 ? (
            <select
              value={focusedTeamId ?? ""}
              onChange={(e) => onFocusTeam(e.target.value || null)}
              className="rounded-md border border-cosmos-line bg-cosmos-surface px-2 py-0.5 text-[11px] text-cosmos-ink outline-none focus:border-cosmos-accent"
              title="切换队伍的 Group Chat"
            >
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[10px] text-cosmos-muted">先在 Teams 建一个队</span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => setHideWorklog((v) => !v)}
            className={`text-[10px] transition ${hideWorklog ? "text-cosmos-accent" : "text-cosmos-muted hover:text-cosmos-ink"}`}
            title="折叠 / 展开 Worklog（agent 的活动流，只给人看）"
          >
            {hideWorklog ? "显示 Worklog" : "隐藏 Worklog"}
          </button>
          <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭活动面板">
            ✕
          </button>
        </div>
      </header>

      <ChatRoom
        team={focusedTeam}
        runId={chatRunId}
        agents={agents}
        hideWorklog={hideWorklog}
        busy={chatRunId ? runBusy : false}
        onDispatched={onDispatched}
        onBootstrap={onBootstrap}
      />
    </div>
  );
}
