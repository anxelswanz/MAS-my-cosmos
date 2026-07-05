// Review & Start (doc 07 §12): shows the Orchestrator's proposed Team + Workflow,
// then Start (approve → run). Status is polled from the Orchestrator — the single
// source of truth. Runs live in a right-side panel, no big blocking dialog.
import { useEffect, useState } from "react";
import { DECISION_LABELS, PATTERN_LABELS, orchestration, type ProposedMember, type TeamRun } from "../lib/orchestration";
import { ArtifactViewer } from "./ArtifactViewer";
import { ScrumBoard } from "./ScrumBoard";

// A candidate teammate the Planner proposed (Q8). Confirm → copies the source agent as
// a new role instance (Q10); reject → drops it and its tasks. Name editable before confirm.
function ProposedRow({ runId, member }: { runId: string; member: ProposedMember }) {
  const [name, setName] = useState(member.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="mb-2 rounded-lg border border-dashed border-cosmos-wait bg-cosmos-bg p-2">
      <div className="text-[10px] text-cosmos-muted">
        角色 {member.role}
        {member.createFromAgentId && ` · 复制自 ${member.createFromAgentId.split("@")[0]}`}
      </div>
      {member.reason && <div className="mt-0.5 text-[10px] text-cosmos-muted">理由：{member.reason}</div>}
      <input
        className="mt-1 w-full rounded-md border border-cosmos-line bg-cosmos-panel px-2 py-1 text-xs"
        value={name}
        onChange={(e) => setName(e.target.value)}
        disabled={busy}
      />
      <div className="mt-1.5 flex gap-2">
        <button
          onClick={() => act(() => orchestration.confirmMember(runId, member.tentativeId, name))}
          disabled={busy || !name.trim()}
          className="flex-1 rounded-md bg-cosmos-accent py-1 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          确认加入
        </button>
        <button
          onClick={() => act(() => orchestration.rejectMember(runId, member.tentativeId))}
          disabled={busy}
          className="rounded-md border border-cosmos-line px-2 py-1 text-xs text-cosmos-error transition hover:bg-cosmos-error/5"
        >
          拒绝
        </button>
      </div>
      {error && <p className="mt-1 text-[10px] text-cosmos-error">⚠ {error}</p>}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  draft: "草稿", planning: "规划中", awaiting_approval: "待开始", running: "运行中",
  paused: "已暂停", completed: "已完成", failed: "失败", cancelled: "已取消",
};

// The panel is "Review & Start" before running; once started it reflects the live phase.
const PANEL_TITLE: Record<string, string> = {
  draft: "Review & Start", planning: "Review & Start", awaiting_approval: "Review & Start",
  running: "In Progress", paused: "Paused", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

export function ReviewPanel({ runId, onClose }: { runId: string; onClose: () => void }) {
  const [run, setRun] = useState<TeamRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [blocker, setBlocker] = useState<TeamRun | null>(null); // team holding the exec slot

  // Poll the run so status reflects the Orchestrator, not the UI.
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await orchestration.getRun(runId);
        if (alive) setRun(r);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void tick();
    const timer = setInterval(tick, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [runId]);

  async function start() {
    setBusy(true);
    setError(null);
    setBlocker(null);
    try {
      await orchestration.approve(runId);
      await orchestration.start(runId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      // Another team is holding the single execution slot → surface it so the user can free it.
      if (/execution slot/i.test(msg)) {
        const runs = await orchestration.listRuns().catch(() => []);
        setBlocker(runs.find((r) => r.holdsExecutionSlot && r.id !== runId) ?? null);
      }
    } finally {
      setBusy(false);
    }
  }

  // Cancel the team that's holding the execution slot, then retry starting this one.
  async function freeSlotAndRetry() {
    if (!blocker) return;
    setBusy(true);
    try {
      await orchestration.cancel(blocker.id);
      setBlocker(null);
      await orchestration.approve(runId);
      await orchestration.start(runId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const hasPending = (run?.proposedMembers?.length ?? 0) > 0;
  const canStart = !hasPending && (run?.status === "planning" || run?.status === "awaiting_approval");

  return (
    <aside className="flex h-full w-[340px] flex-col border-l border-cosmos-line bg-cosmos-panel">
      <header className="flex items-center justify-between border-b border-cosmos-line px-5 py-4">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-cosmos-ink">
            {run ? PANEL_TITLE[run.status] ?? "Review & Start" : "Review & Start"}
          </span>
          {run && <span className="text-[10px] text-cosmos-muted">{STATUS_LABEL[run.status] ?? run.status}</span>}
        </div>
        <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">✕</button>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {!run ? (
          <p className="text-xs text-cosmos-muted">加载中…</p>
        ) : (
          <>
            <section>
              <h3 className="mb-1 text-xs font-semibold text-cosmos-muted">目标</h3>
              <p className="text-sm text-cosmos-ink">{run.objective}</p>
            </section>

            {run.mode !== "scrum" && run.pattern && (
              <section className="rounded-lg border border-cosmos-line bg-cosmos-bg px-2.5 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold text-cosmos-muted">编排结构</span>
                  <span className="rounded bg-cosmos-accent/10 px-1.5 py-0.5 text-[11px] font-semibold text-cosmos-accent">
                    {PATTERN_LABELS[run.pattern] ?? run.pattern}
                  </span>
                </div>
                {run.rationale && <p className="mt-1 text-[11px] text-cosmos-muted">{run.rationale}</p>}
              </section>
            )}
            <section>
              <h3 className="mb-1 text-xs font-semibold text-cosmos-muted">团队</h3>
              <p className="text-sm text-cosmos-ink">
                Lead: <span className="font-semibold">{run.team.leadAgentId.split("@")[0]}</span>
              </p>
              <ul className="mt-1 space-y-0.5">
                {run.team.members.map((m) => (
                  <li key={m.agentId} className="text-xs text-cosmos-muted">
                    {m.agentId.split("@")[0]} — {m.role}
                  </li>
                ))}
              </ul>
            </section>

            {(run.proposedMembers?.length ?? 0) > 0 && (
              <section>
                <h3 className="mb-1 text-xs font-semibold text-cosmos-wait">候选成员（需确认）</h3>
                {run.proposedMembers!.map((p) => (
                  <ProposedRow key={p.tentativeId} runId={runId} member={p} />
                ))}
              </section>
            )}
            {run.mode === "scrum" && run.scrum ? (
              <ScrumBoard scrum={run.scrum} />
            ) : (
            <section>
              <h3 className="mb-1 text-xs font-semibold text-cosmos-muted">Workflow（v{run.workflow.version}）</h3>
              <p className="mb-1.5 break-all text-[10px] text-cosmos-muted">
                产物目录：{run.workspaceDir ? run.workspaceDir : `~/.my-cosmos/teams/${run.team.id}/workspace/`}
              </p>
              <ol className="space-y-1.5">
                {run.workflow.tasks.map((t) => (
                  <li key={t.id} className="rounded-lg border border-cosmos-line bg-cosmos-bg p-2">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-cosmos-ink">{t.title}</span>
                      <span className="text-[10px] uppercase text-cosmos-muted">{t.status}</span>
                    </div>
                    <div className="mt-0.5 text-[10px] text-cosmos-muted">
                      @{t.assigneeAgentId.split("@")[0]} · {DECISION_LABELS[t.decision] ?? t.decision}
                      {t.dependsOn.length > 0 && ` · 依赖 ${t.dependsOn.join(", ")}`}
                    </div>
                    {t.result && (
                      <div className="mt-1 rounded border border-cosmos-line bg-cosmos-panel p-1.5">
                        <div className="text-[10px] text-cosmos-ink">{t.result.summary}</div>
                        {t.result.artifactPaths.length > 0 && (
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            {t.result.artifactPaths.map((p) => (
                              <button
                                key={p}
                                onClick={() => setViewing(p)}
                                className="rounded bg-cosmos-run/10 px-1.5 py-0.5 text-[10px] text-cosmos-run underline-offset-2 hover:underline"
                                title="点击预览"
                              >
                                📄 {p}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {t.lastError && <div className="mt-0.5 text-[10px] text-cosmos-error">⚠ {t.lastError.message}</div>}
                  </li>
                ))}
              </ol>
            </section>
            )}
          </>
        )}
        {error && <p className="text-xs text-cosmos-error">⚠ {error}</p>}
        {blocker && (
          <div className="rounded-lg border border-cosmos-wait bg-cosmos-wait/5 p-2">
            <p className="text-[11px] text-cosmos-ink">
              队伍「{blocker.team.name}」正在占用执行槽（{STATUS_LABEL[blocker.status] ?? blocker.status}）。
            </p>
            <button
              onClick={freeSlotAndRetry}
              disabled={busy}
              className="mt-1.5 w-full rounded-md bg-cosmos-wait py-1 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
            >
              取消它并重试
            </button>
          </div>
        )}
      </div>

      <footer className="border-t border-cosmos-line px-5 py-4">
        {run?.status === "running" ? (
          <button
            onClick={() => orchestration.pause(runId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}
            className="w-full rounded-lg border border-cosmos-line py-2 text-sm font-semibold text-cosmos-ink transition hover:bg-cosmos-bg"
            title="打断当前正在跑的 agent，并暂停后续任务"
          >
            ⏸ 暂停任务
          </button>
        ) : run?.status === "paused" ? (
          <button
            onClick={() => orchestration.start(runId).catch((e) => setError(e instanceof Error ? e.message : String(e)))}
            className="w-full rounded-lg bg-cosmos-accent py-2 text-sm font-semibold text-white transition hover:opacity-90"
            title="从被打断的任务继续"
          >
            ▶ 继续任务
          </button>
        ) : (
          <button
            onClick={start}
            disabled={!canStart || busy}
            className="w-full rounded-lg bg-cosmos-accent py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {busy ? "启动中…" : "Start Team"}
          </button>
        )}
      </footer>

      {viewing && run && (
        <ArtifactViewer
          team={run.team.id}
          workspaceDir={run.workspaceDir ?? null}
          path={viewing}
          onClose={() => setViewing(null)}
        />
      )}
    </aside>
  );
}
