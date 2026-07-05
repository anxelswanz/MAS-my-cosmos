// Persistent Team Frame — every team with members on the canvas is wrapped in one of these, so a
// team always reads as a bounded group (Doc issue: 画布中已有队伍的 agents 需要被 frame 框起来).
// It's purely a visual container: pointer-events-none so it never eats canvas clicks / box-select;
// only the header re-enables events for its button. Click the header to open the team's Group Chat.
import type { NodeProps } from "@xyflow/react";
import { useCanvas } from "../CanvasContext";

export interface TeamGroupFrameData {
  teamId: string;
  width: number;
  height: number;
  teamName: string;
  memberCount: number;
  [key: string]: unknown;
}

export function TeamGroupFrameNode({ data }: NodeProps) {
  const { teamId, width, height, teamName, memberCount } = data as TeamGroupFrameData;
  const { onOpenTeamChat } = useCanvas();
  return (
    <div
      className="pointer-events-none rounded-2xl border-2"
      style={{ width, height, borderColor: "#7C5CFF55", background: "rgba(124,92,255,0.05)" }}
    >
      <div className="pointer-events-auto flex items-center gap-2 rounded-t-2xl border-b border-cosmos-line/50 bg-cosmos-panel/70 px-3 py-1.5 backdrop-blur-sm">
        <span className="text-sm font-semibold text-cosmos-ink">{teamName}</span>
        <span className="text-[10px] text-cosmos-muted">{memberCount} 名成员</span>
        <button
          onClick={() => onOpenTeamChat?.(teamId)}
          className="nodrag ml-auto rounded-lg bg-cosmos-accent/90 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-cosmos-accent"
          title="打开这支队伍的 Group Chat"
        >
          💬 Group Chat
        </button>
      </div>
    </div>
  );
}
