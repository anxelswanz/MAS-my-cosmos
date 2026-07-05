// The small popup beside a selected circle. Read-only agent info only — there is no
// per-agent task assignment (all work goes through the Orchestrator: box-select to form
// a team, or "Plan a Team"). Editing config is behind the gear button.
import type { Agent } from "../types";
import { needsProvider } from "../types";

interface Props {
  agent: Agent;
  onOpenAdvanced: (id: string) => void;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="text-cosmos-muted">{label}</span>
      <span className="truncate text-cosmos-ink">{value}</span>
    </div>
  );
}

export function AgentPopup({ agent, onOpenAdvanced }: Props) {
  return (
    <div className="nodrag nopan nowheel w-56 rounded-2xl border border-cosmos-line bg-cosmos-panel p-3 shadow-popup">
      <div className="mb-2 flex items-center justify-between">
        <span className="truncate text-sm font-semibold text-cosmos-ink">{agent.name}</span>
        <button
          onClick={() => onOpenAdvanced(agent.id)}
          className="rounded-md border border-cosmos-line px-2 py-1 text-xs text-cosmos-muted transition hover:text-cosmos-ink"
          title="配置 / 高级设置"
          aria-label="配置"
        >
          ⚙
        </button>
      </div>
      <div className="space-y-1">
        <Row label="Backend" value={agent.backend} />
        {needsProvider(agent.backend) && <Row label="Provider" value={agent.provider || "—"} />}
        <Row label="Model" value={agent.model || "—"} />
        <Row label="记忆" value={agent.memory} />
      </div>
      <p className="mt-2 text-[10px] leading-4 text-cosmos-muted">
        任务由 Orchestrator 统一分配：框选多个 agent 组队，或用「Plan a Team」提交目标。
      </p>
    </div>
  );
}
