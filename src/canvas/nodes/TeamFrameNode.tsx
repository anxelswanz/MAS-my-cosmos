// Team Frame (doc 07 §6, Q25) — ONE container that wraps the whole team: the member agent
// circles live inside it in Overview, and the task DAG takes over in Workflow. Two header
// buttons switch between two mutually exclusive focus modes (App.tsx hides/shows the agent
// icons accordingly — this component only renders the frame chrome itself):
//   • Overview: agents + their handoff/comm edges, DAG hidden.
//   • Workflow: the full task DAG + dependency lines, every agent icon hidden.
// The frame persists for the life of the run; an ✕ to close it appears only once the run
// has finished. The body is pointer-transparent so agents/canvas underneath stay usable.
import type { NodeProps } from "@xyflow/react";
import type { TeamRunStatus } from "../../lib/orchestration";
import { useCanvas } from "../CanvasContext";

const STATUS: Record<TeamRunStatus, { color: string; label: string }> = {
  draft: { color: "#565A7E", label: "草稿" },
  planning: { color: "#7C5CFF", label: "规划中" },
  awaiting_approval: { color: "#F2A93B", label: "待开始" },
  running: { color: "#38D39F", label: "运行中" },
  paused: { color: "#5FD0FF", label: "已暂停" },
  completed: { color: "#38D39F", label: "已完成" },
  failed: { color: "#FF5C6C", label: "失败" },
  cancelled: { color: "#6B6F92", label: "已取消" },
};

export interface TeamFrameData {
  view: "overview" | "workflow";
  width: number;
  height: number;
  teamName: string;
  lead: string;
  status: TeamRunStatus;
  members: { name: string; role: string }[];
  progress: { done: number; total: number };
  [key: string]: unknown;
}

export function TeamFrameNode({ data }: NodeProps) {
  const { view, width, height, teamName, lead, status, progress } = data as TeamFrameData;
  const { frame } = useCanvas();
  const s = STATUS[status] ?? STATUS.draft;
  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  const tab = (v: "overview" | "workflow", label: string) => (
    <button
      onClick={() => frame?.setView(v)}
      className={`nodrag rounded px-2 py-0.5 text-[10px] font-semibold transition ${
        view === v ? "bg-cosmos-accent text-white" : "text-cosmos-muted hover:bg-cosmos-surface"
      }`}
    >
      {label}
    </button>
  );

  return (
    // pointer-events-none so the big frame body never eats canvas clicks / box-select;
    // only the header re-enables pointer events for its buttons. The header also doubles
    // as the drag handle (see App.tsx persistPosition) — its buttons get "nodrag" so
    // clicking them doesn't get eaten by the node-drag gesture.
    <div
      className="pointer-events-none rounded-xl border-2 bg-cosmos-panel/20"
      style={{ width, height, borderColor: `${s.color}88` }}
    >
      <div className="pointer-events-auto flex items-center gap-2 rounded-t-lg border-b border-cosmos-line/60 bg-cosmos-panel px-3 py-1.5">
        <span className="text-sm font-semibold text-cosmos-ink">{teamName}</span>
        <span className="text-[10px] text-cosmos-muted">Lead: {lead.split("@")[0]}</span>
        <div className="ml-2 flex items-center gap-0.5 rounded-md bg-cosmos-bg/60 p-0.5">
          {tab("overview", "Overview")}
          {tab("workflow", "Workflow")}
        </div>
        <span className="ml-auto text-[10px] tabular-nums text-cosmos-muted">
          {progress.done}/{progress.total}
        </span>
        <span
          className="rounded px-1.5 py-0.5 text-[10px] font-semibold text-white"
          style={{ background: s.color }}
        >
          {s.label}
        </span>
        {status === "running" && frame && (
          <button
            onClick={frame.onPause}
            className="nodrag ml-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-cosmos-ink transition hover:bg-cosmos-bg"
            title="暂停：打断当前正在跑的 agent，暂停后续任务"
          >
            ⏸ 暂停
          </button>
        )}
        {status === "paused" && frame && (
          <button
            onClick={frame.onResume}
            className="nodrag ml-1 rounded bg-cosmos-accent px-1.5 py-0.5 text-[10px] font-semibold text-white transition hover:opacity-90"
            title="继续：从被打断的任务重新开始"
          >
            ▶ 继续
          </button>
        )}
        {frame?.canClose && (
          <button
            onClick={frame.onClose}
            className="nodrag ml-1 text-cosmos-muted hover:text-cosmos-error"
            title={frame.canCancel ? "取消这次任务" : "关闭队伍"}
            aria-label="关闭队伍"
          >
            ✕
          </button>
        )}
      </div>
      {/* thin progress bar under the header, both views */}
      <div className="pointer-events-none h-1 w-full bg-cosmos-bg/60">
        <div className="h-full" style={{ width: `${pct}%`, background: s.color }} />
      </div>
    </div>
  );
}
