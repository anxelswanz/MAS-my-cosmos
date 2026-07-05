// A Workflow Task node (doc 07 §8) — distinct from an Agent. Shows the step, its
// assignee and live status. Status comes from the Orchestrator.
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { TaskRunStatus, WorkflowTask } from "../../lib/orchestration";

const STATUS: Record<TaskRunStatus, { color: string; label: string }> = {
  pending: { color: "#565A7E", label: "待运行" },
  ready: { color: "#5FD0FF", label: "就绪" },
  running: { color: "#38D39F", label: "执行中" },
  waiting: { color: "#F2A93B", label: "等待" },
  paused: { color: "#6B6F92", label: "暂停" },
  completed: { color: "#38D39F", label: "完成" },
  failed: { color: "#FF5C6C", label: "失败" },
  cancelled: { color: "#6B6F92", label: "取消" },
};

export interface TaskNodeData {
  task: WorkflowTask;
  [key: string]: unknown;
}

export function TaskNode({ data }: NodeProps) {
  const { task } = data as TaskNodeData;
  const s = STATUS[task.status] ?? STATUS.pending;
  const running = task.status === "running";

  return (
    <div
      className="w-56 rounded-xl border bg-cosmos-panel px-3 py-2 shadow-panel"
      style={{ borderColor: s.color, borderLeftWidth: 4 }}
    >
      <Handle type="target" position={Position.Left} />
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-semibold text-cosmos-ink">{task.title}</span>
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold text-white ${running ? "cosmos-glow" : ""}`}
          style={{ background: s.color, ["--glow" as string]: `${s.color}66` }}
        >
          {s.label}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-[10px] text-cosmos-muted">
        <span>@{task.assigneeAgentId.split("@")[0]}</span>
        {(task.attempts ?? 0) > 1 && <span>重试×{(task.attempts ?? 1) - 1}</span>}
      </div>
      {task.lastError && (
        <div className="mt-1 truncate text-[10px] text-cosmos-error" title={task.lastError.message}>
          ⚠ {task.lastError.message}
        </div>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
