// Managed Agents — the "armory" right sidebar. The roster (every agent you've created) lives
// here, separate from the canvas. These are the troops you can deploy: drag a card onto the
// canvas to field it. Deleting a card from the canvas only pulls it back to the armory; only
// the ✕/删除 in its config actually destroys the agent. Replaces the old ☰ AgentsList.
import { useState } from "react";
import { Avatar } from "../lib/Avatar";
import type { Agent } from "../types";

export const AGENT_DND_MIME = "application/mycosmos-agent";

interface Props {
  open: boolean;
  agents: Agent[];
  isPlaced: (id: string) => boolean;
  onNewAgent: () => void;
  onOpenConfig: (id: string) => void;
  onLocate: (id: string) => void;
  onReorder: (draggedId: string, targetId: string, before: boolean) => void;
  onClose: () => void;
}

export function ManagedAgentsPanel({
  open,
  agents,
  isPlaced,
  onNewAgent,
  onOpenConfig,
  onLocate,
  onReorder,
  onClose,
}: Props) {
  const deployed = agents.filter((a) => isPlaced(a.id)).length;
  // Drag-to-reorder state: which card is being dragged, and the insertion marker (a target
  // card + whether the drop goes before/after it). The same HTML5 drag also feeds canvas
  // drops — the target element decides the action (list item → reorder, canvas → deploy).
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; before: boolean } | null>(null);

  const clearDrag = () => {
    setDragId(null);
    setOver(null);
  };

  return (
    // No full-screen scrim: it would sit over the canvas and swallow the drop when you drag a
    // card out. The panel is a docked side sheet — close it via the header button or ✕.
    <>
      <aside
        className={`fixed inset-y-0 right-0 z-50 flex w-[336px] flex-col border-l border-cosmos-line bg-cosmos-panel shadow-popup transition-transform duration-200 ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <header className="flex items-center justify-between border-b border-cosmos-line px-4 py-3">
          <div>
            <h2 className="text-sm font-bold tracking-tight text-cosmos-ink">Managed Agents</h2>
            <p className="text-[11px] text-cosmos-muted">
              你的兵库 · {agents.length} 名 · {deployed} 已上阵
            </p>
          </div>
          <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">
            ✕
          </button>
        </header>

        <div className="px-4 py-3">
          <button
            onClick={onNewAgent}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-cosmos-accent/60 bg-cosmos-accent/5 py-2.5 text-sm font-semibold text-cosmos-accent transition hover:bg-cosmos-accent/10"
          >
            <span className="text-base leading-none">＋</span> New Agent
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {agents.length === 0 ? (
            <p className="px-2 py-8 text-center text-xs text-cosmos-muted">
              兵库是空的 —— 点「＋ New Agent」招募第一名成员
            </p>
          ) : (
            <ul className="space-y-1.5">
              {agents.map((a) => {
                const placed = isPlaced(a.id);
                const marker = over?.id === a.id ? over.before : null;
                return (
                  <li
                    key={a.id}
                    onDragOver={(e) => {
                      if (!e.dataTransfer.types.includes(AGENT_DND_MIME) || dragId === a.id) return;
                      e.preventDefault(); // allow drop → reorder
                      const r = e.currentTarget.getBoundingClientRect();
                      setOver({ id: a.id, before: e.clientY < r.top + r.height / 2 });
                    }}
                    onDrop={(e) => {
                      if (!dragId || dragId === a.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onReorder(dragId, a.id, e.clientY < e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2);
                      clearDrag();
                    }}
                    style={
                      marker === true
                        ? { boxShadow: "inset 0 2px 0 0 #7C5CFF" }
                        : marker === false
                          ? { boxShadow: "inset 0 -2px 0 0 #7C5CFF" }
                          : undefined
                    }
                    className="rounded-[13px]"
                  >
                    <div
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(AGENT_DND_MIME, a.id);
                        e.dataTransfer.effectAllowed = "copyMove";
                        setDragId(a.id);
                      }}
                      onDragEnd={clearDrag}
                      className={`group flex items-center gap-3 rounded-xl border px-3 py-2 transition ${
                        dragId === a.id ? "opacity-40 " : ""
                      }${
                        placed
                          ? "border-cosmos-line bg-cosmos-bg/60"
                          : "cursor-grab border-cosmos-line bg-cosmos-panel hover:border-cosmos-accent/50 hover:bg-cosmos-bg active:cursor-grabbing"
                      }`}
                    >
                      <Avatar avatar={a.avatar} identity={a.id} size={36} />
                      <button
                        onClick={() => (placed ? onLocate(a.id) : onOpenConfig(a.id))}
                        className="min-w-0 flex-1 text-left"
                        title={placed ? "定位到画布上的它" : "点开配置"}
                      >
                        <span className="block truncate text-sm font-semibold text-cosmos-ink">{a.name}</span>
                        <span className="block truncate text-[10px] text-cosmos-muted">{a.backend}</span>
                      </button>
                      {placed ? (
                        <span className="shrink-0 rounded-md bg-cosmos-run/15 px-1.5 py-0.5 text-[10px] font-semibold text-cosmos-run">
                          已上阵
                        </span>
                      ) : (
                        <span
                          className="shrink-0 text-[10px] text-cosmos-muted opacity-0 transition group-hover:opacity-100"
                          aria-hidden
                        >
                          拖到画布 ⇢
                        </span>
                      )}
                      <button
                        onClick={() => onOpenConfig(a.id)}
                        className="shrink-0 text-cosmos-muted opacity-0 transition hover:text-cosmos-ink group-hover:opacity-100"
                        title="配置"
                        aria-label="配置"
                      >
                        ⚙
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </>
  );
}
