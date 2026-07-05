// Proposed (candidate) teammate node (doc 07 §11.3): a半透明虚线 node the Planner
// suggested. Not a real member until confirmed in the Review panel (HITL).
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { ProposedMember } from "../../lib/orchestration";

export interface ProposedAgentNodeData {
  member: ProposedMember;
  [key: string]: unknown;
}

export function ProposedAgentNode({ data }: NodeProps) {
  const { member } = data as ProposedAgentNodeData;
  return (
    <div className="w-48 rounded-xl border-2 border-dashed border-cosmos-wait bg-cosmos-panel/50 px-3 py-2 opacity-80">
      <Handle type="target" position={Position.Left} />
      <div className="flex items-center justify-between">
        <span className="truncate text-sm font-semibold text-cosmos-ink">{member.name}</span>
        <span className="rounded bg-cosmos-wait px-1.5 py-0.5 text-[10px] font-semibold text-white">候选</span>
      </div>
      <div className="mt-0.5 text-[10px] text-cosmos-muted">
        {member.role}
        {member.createFromAgentId && ` · 复制自 ${member.createFromAgentId.split("@")[0]}`}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
