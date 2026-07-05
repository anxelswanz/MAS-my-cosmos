// An agent on the canvas is a single circle (avatar + name) with a status glow.
// When selected, a small popup (NodeToolbar) appears beside it — that's where you
// give it a task and do quick config. No emoji: the avatar is an image.
//
// Everything dynamic (agent config, run state, callbacks) comes from CanvasContext,
// so live updates never rebuild the ReactFlow nodes array (which would break dragging).
import { Handle, NodeToolbar, Position, type NodeProps } from "@xyflow/react";
import { Avatar } from "../lib/Avatar";
import { AgentPopup } from "./AgentPopup";
import { IDLE_RUN, useCanvas } from "./CanvasContext";
import type { RunStatus } from "../types";

const STATUS_COLOR: Record<RunStatus, string> = {
  idle: "#565A7E",
  thinking: "#A58CFF",
  running: "#38D39F",
  waiting: "#F2A93B",
  error: "#FF5C6C",
};

const STATUS_LABEL: Record<RunStatus, string> = {
  idle: "",
  thinking: "思考中",
  running: "执行中",
  waiting: "等待确认",
  error: "出错",
};

export function AgentNode({ id, selected }: NodeProps) {
  const { agentsById, rolesById, runStates, onOpenAdvanced, onRemoveFromCanvas, selectionCount } = useCanvas();
  const agent = agentsById.get(id);
  if (!agent) return null;

  const run = runStates[id] ?? IDLE_RUN;
  const status = run.status;
  const color = STATUS_COLOR[status];
  const active = status !== "idle";
  const role = rolesById.get(id); // team role assigned by the Orchestrator (when in a run)

  return (
    <div className="flex select-none flex-col items-center gap-1.5">
      <NodeToolbar isVisible={selected && selectionCount === 1} position={Position.Right} offset={16}>
        <AgentPopup agent={agent} onOpenAdvanced={onOpenAdvanced} />
      </NodeToolbar>

      <div className="relative">
        <div
          className={`grid h-16 w-16 place-items-center rounded-full bg-cosmos-panel shadow-panel transition ${
            active ? "cosmos-glow" : ""
          }`}
          style={{
            border: `2px solid ${selected ? "#7C5CFF" : "#2A2E4E"}`,
            boxShadow: selected ? "0 0 20px -2px rgba(124,92,255,0.6)" : undefined,
            ["--glow" as string]: `${color}66`,
          }}
        >
          <Avatar avatar={agent.avatar} identity={agent.id} size={56} />
        </div>
        {selected && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemoveFromCanvas(id);
            }}
            className="absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full border border-cosmos-line bg-cosmos-panel text-[11px] leading-none text-cosmos-muted shadow-sm transition hover:border-cosmos-error hover:text-cosmos-error"
            title="从画布移除（仍保留在兵库）"
            aria-label="从画布移除"
          >
            ✕
          </button>
        )}
      </div>
      <div className="flex flex-col items-center leading-tight">
        <span className="text-sm font-semibold text-cosmos-ink">{agent.name}</span>
        {role && (
          <span className="mt-0.5 max-w-[120px] truncate rounded-full bg-cosmos-accent/10 px-1.5 py-0.5 text-[10px] font-semibold text-cosmos-accent">
            {role}
          </span>
        )}
        <span className="text-[10px] text-cosmos-muted">
          {active ? STATUS_LABEL[status] : role ? "" : agent.backend}
        </span>
      </div>
      <Handle type="target" position={Position.Top} />
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
