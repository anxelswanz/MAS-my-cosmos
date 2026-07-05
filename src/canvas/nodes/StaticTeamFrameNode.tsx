// Static Team Frame — the container you get when you click a saved Team in the Teams panel
// and it drops onto the canvas. It wraps the member agent circles BEFORE any run exists.
// Header shows the team name + a 「派任务」 button that opens the composer preset with these
// members. Once a run is created for them, App hides this and the run-driven TeamFrameNode
// (useWorkflowLayer) takes over — so the same team is never double-framed.
import type { NodeProps } from "@xyflow/react";
import { useCanvas } from "../CanvasContext";

export interface StaticTeamFrameData {
  width: number;
  height: number;
  teamName: string;
  memberCount: number;
  [key: string]: unknown;
}

export function StaticTeamFrameNode({ data }: NodeProps) {
  const { width, height, teamName, memberCount } = data as StaticTeamFrameData;
  const { staticFrame } = useCanvas();

  return (
    // pointer-events-none so the frame body never eats canvas clicks / box-select; only the
    // header re-enables pointer events for its buttons. The header also doubles as the drag
    // handle (see App.tsx persistPosition) — its buttons get "nodrag" so clicking them
    // doesn't get eaten by the node-drag gesture. Dashed border distinguishes a pre-run
    // static team from an active run frame (solid).
    <div
      className="pointer-events-none rounded-xl border-2 border-dashed"
      style={{ width, height, borderColor: "#7C5CFF88", background: "rgba(124,92,255,0.06)" }}
    >
      <div className="pointer-events-auto flex items-center gap-2 rounded-t-lg border-b border-cosmos-line/60 bg-cosmos-panel px-3 py-1.5">
        <span className="text-sm font-semibold text-cosmos-ink">{teamName}</span>
        <span className="text-[10px] text-cosmos-muted">{memberCount} 名成员 · 待派任务</span>
        <button
          onClick={() => staticFrame?.onDispatch()}
          className="nodrag ml-auto rounded-lg bg-cosmos-accent px-2.5 py-1 text-[11px] font-semibold text-white transition hover:opacity-90"
        >
          派任务
        </button>
        <button
          onClick={() => staticFrame?.onDismiss()}
          className="nodrag text-cosmos-muted hover:text-cosmos-error"
          title="收起队框（成员留在画布）"
          aria-label="收起队框"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
