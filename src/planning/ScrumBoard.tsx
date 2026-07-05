// Scrum board — the run panel content for a Scrum run (doc: scrum-mode). Unlike the workflow
// view (a task DAG), this shows the human Scrum flow: a living Product Backlog (top X by
// priority), the current sprint, and each sprint's contract (Definition of Done + the
// executable acceptance command) + verdict. No per-stage task nodes.
import type { ScrumState, Sprint, SprintStatus } from "../lib/orchestration";

const TOP_X = 6; // backlog is a living list — show the highest-priority slice

const BACKLOG_CHIP: Record<string, string> = {
  todo: "bg-cosmos-bg text-cosmos-muted",
  in_sprint: "bg-cosmos-accent/10 text-cosmos-accent",
  done: "bg-cosmos-run/15 text-cosmos-run",
};

const SPRINT_STAGE: Record<SprintStatus, { label: string; color: string }> = {
  pending: { label: "待开始", color: "#565A7E" },
  negotiating: { label: "谈合同", color: "#7C5CFF" },
  replanning: { label: "重规划", color: "#F2A93B" },
  building: { label: "构建中", color: "#A58CFF" },
  evaluating: { label: "验收中", color: "#F2A93B" },
  done: { label: "已通过", color: "#38D39F" },
  blocked: { label: "受阻", color: "#FF5C6C" },
};

const FLOW: { key: SprintStatus[]; label: string }[] = [
  { key: ["negotiating", "replanning", "pending"], label: "合同" },
  { key: ["building"], label: "构建" },
  { key: ["evaluating"], label: "验收" },
  { key: ["done"], label: "完成" },
];

export function ScrumBoard({ scrum }: { scrum: ScrumState }) {
  const total = scrum.sprints.length;
  const current = scrum.sprints.find((s) => s.id === scrum.currentSprintId);
  const backlog = [...scrum.backlog].sort((a, b) => a.priority - b.priority);
  const shown = backlog.slice(0, TOP_X);

  return (
    <>
      <section>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-xs font-semibold text-cosmos-muted">Product Backlog</h3>
          <span className="text-[10px] text-cosmos-muted">
            {backlog.filter((b) => b.status === "done").length}/{backlog.length} 完成
          </span>
        </div>
        <ul className="space-y-1">
          {shown.map((b) => (
            <li key={b.id} className="flex items-center gap-2 rounded-md border border-cosmos-line bg-cosmos-bg px-2 py-1">
              <span className="text-[10px] tabular-nums text-cosmos-muted">#{b.priority}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-cosmos-ink">{b.title}</span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${BACKLOG_CHIP[b.status]}`}>
                {b.status === "in_sprint" ? "进行中" : b.status === "done" ? "完成" : "待办"}
              </span>
            </li>
          ))}
          {backlog.length > TOP_X && (
            <li className="px-2 text-[10px] text-cosmos-muted">…还有 {backlog.length - TOP_X} 条（按优先级）</li>
          )}
        </ul>
      </section>

      <section>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-xs font-semibold text-cosmos-muted">Sprints</h3>
          {current && (
            <span className="text-[10px] font-semibold text-cosmos-accent">
              Sprint {current.index} / {total}
            </span>
          )}
        </div>
        <ol className="space-y-2">
          {scrum.sprints.map((s) => (
            <SprintCard key={s.id} sprint={s} active={s.id === scrum.currentSprintId} />
          ))}
        </ol>
      </section>
    </>
  );
}

function SprintCard({ sprint: s, active }: { sprint: Sprint; active: boolean }) {
  const stage = SPRINT_STAGE[s.status];
  const activeFlowIdx = FLOW.findIndex((f) => f.key.includes(s.status));
  return (
    <li className={`rounded-lg border p-2 ${active ? "border-cosmos-accent" : "border-cosmos-line bg-cosmos-bg"}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-cosmos-ink">
          S{s.index} · {s.name}
        </span>
        <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold text-white" style={{ background: stage.color }}>
          {stage.label}
        </span>
      </div>

      {/* Sprint flow strip (合同 → 构建 → 验收 → 完成) */}
      <div className="mt-1.5 flex items-center gap-1">
        {FLOW.map((f, i) => {
          const done = s.status === "done" || (activeFlowIdx >= 0 && i < activeFlowIdx);
          const on = activeFlowIdx === i && s.status !== "done";
          return (
            <div key={f.label} className="flex flex-1 items-center gap-1">
              <span
                className={`flex-1 rounded-full py-0.5 text-center text-[9px] font-semibold ${
                  done ? "bg-cosmos-run/15 text-cosmos-run" : on ? "bg-cosmos-accent/15 text-cosmos-accent" : "bg-cosmos-bg text-cosmos-muted"
                }`}
              >
                {f.label}
              </span>
            </div>
          );
        })}
      </div>

      {s.goal && <p className="mt-1.5 text-[11px] text-cosmos-ink">🎯 {s.goal}</p>}
      {s.deliverables.length > 0 && (
        <p className="mt-0.5 text-[10px] text-cosmos-muted">交付物：{s.deliverables.join("；")}</p>
      )}

      {s.contract && (
        <div className="mt-1.5 rounded-md border border-cosmos-line bg-cosmos-panel p-1.5">
          <p className="text-[10px] text-cosmos-ink">
            <span className="font-semibold">DoD：</span>
            {s.contract.definitionOfDone}
          </p>
          <p className="mt-0.5 break-all font-mono text-[10px] text-cosmos-muted">
            <span className="font-semibold not-italic">验收：</span>
            {s.contract.verifyCommand}
          </p>
        </div>
      )}

      {s.lastVerdict && (
        <p className={`mt-1 text-[10px] font-semibold ${s.lastVerdict.passed ? "text-cosmos-run" : "text-cosmos-error"}`}>
          {s.lastVerdict.passed ? "✅ 验收通过" : "❌ 验收未过"}
          {s.buildRounds ? ` · 第 ${s.buildRounds} 轮` : ""}
        </p>
      )}
      {s.feedback && s.status !== "done" && (
        <p className="mt-0.5 text-[10px] text-cosmos-wait">↩ {s.feedback}</p>
      )}
    </li>
  );
}
