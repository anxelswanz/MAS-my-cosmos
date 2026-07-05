// History — the past-&-present Team Runs right sidebar. Every run the Orchestrator knows about
// (running, paused, interrupted, or finished) is listed here, most-recent first. This is the
// recovery entry point: if the task frame vanished (a WebView reload drops the in-memory
// reviewRunId), open History and click the run to re-attach the canvas to it. For a stopped run
// (paused / cancelled / failed) "继续" re-opens it and the SAME team picks the SAME workflow /
// scrum back up on top of the tasks already completed.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { orchestration, type TeamRun, type TeamRunStatus } from "../lib/orchestration";

interface Props {
  open: boolean;
  activeRunId: string | null; // the run currently attached to the canvas
  onOpenRun: (run: TeamRun) => void; // re-attach the canvas to this run
  onContinueRun: (run: TeamRun) => void; // resume/continue (paused or terminal)
  onDeleteRun: (run: TeamRun, purgeWorkspace: boolean) => Promise<{ workspacePurged: boolean; workspaceDir: string }>;
  onClose: () => void;
}

interface WorkspaceInfo {
  workspaceDir: string;
  managed: boolean; // inside the managed root → safe to purge
  exists: boolean;
}

// A run's workspace is shared per team by default (all its runs write into the same folder);
// an explicit workspaceDir is its own. This key groups runs by the folder they'd purge, so we
// can warn when deleting one run's files would wipe siblings'.
const workspaceKey = (run: TeamRun) => run.workspaceDir ?? `team:${run.team.id}`;

const STATUS: Record<TeamRunStatus, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "text-cosmos-muted border-cosmos-line" },
  planning: { label: "规划中", cls: "text-cosmos-wait border-cosmos-wait/50" },
  awaiting_approval: { label: "待审阅", cls: "text-cosmos-wait border-cosmos-wait/50" },
  running: { label: "执行中", cls: "text-cosmos-accent border-cosmos-accent/50" },
  paused: { label: "已暂停", cls: "text-cosmos-wait border-cosmos-wait/50" },
  completed: { label: "已完成", cls: "text-cosmos-ok border-cosmos-ok/50" },
  failed: { label: "失败", cls: "text-cosmos-error border-cosmos-error/50" },
  cancelled: { label: "已中断", cls: "text-cosmos-muted border-cosmos-line" },
};

// A stopped run whose work can be picked back up on the same workflow/scrum.
const RESUMABLE = new Set<TeamRunStatus>(["paused", "cancelled", "failed"]);

function progressOf(run: TeamRun): { done: number; total: number } {
  if (run.mode === "scrum") {
    const sprints = run.scrum?.sprints ?? [];
    return { done: sprints.filter((s) => s.status === "done").length, total: sprints.length };
  }
  const tasks = run.workflow.tasks;
  return { done: tasks.filter((t) => t.status === "completed").length, total: tasks.length };
}

function timeAgo(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "刚刚";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

export function HistoryPanel({ open, activeRunId, onOpenRun, onContinueRun, onDeleteRun, onClose }: Props) {
  const [runs, setRuns] = useState<TeamRun[]>([]);
  const [pendingDelete, setPendingDelete] = useState<TeamRun | null>(null);
  const [wsInfo, setWsInfo] = useState<WorkspaceInfo | null>(null); // resolved folder path for the dialog
  const [wsError, setWsError] = useState<string | null>(null); // path lookup failed (e.g. stale sidecar)
  const [pathChecked, setPathChecked] = useState(false); // user ticked "我已检查路径"
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Open the delete dialog for a run: reset the gate and fetch the EXACT folder path so the user
  // can verify what a purge would wipe.
  function askDelete(run: TeamRun) {
    setPendingDelete(run);
    setWsInfo(null);
    setWsError(null);
    setPathChecked(false);
    setError(null);
    orchestration
      .workspaceInfo(run.id)
      .then((info) => { setWsInfo(info); setWsError(null); })
      .catch((err) => setWsError(err instanceof Error ? err.message : String(err)));
  }

  // Poll while open so statuses/progress stay live (a run keeps advancing in the sidecar even
  // when its frame isn't on the canvas).
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const tick = () =>
      orchestration
        .listRuns()
        .then((r) => alive && setRuns(r.slice().sort((a, b) => b.updatedAt - a.updatedAt)))
        .catch(() => {});
    void tick();
    const timer = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [open]);

  // Runs (besides this one) whose files live in the same workspace — purging hits them too.
  const sharedSiblings = pendingDelete
    ? runs.filter((r) => r.id !== pendingDelete.id && workspaceKey(r) === workspaceKey(pendingDelete)).length
    : 0;

  async function runDelete(purgeWorkspace: boolean) {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await onDeleteRun(pendingDelete, purgeWorkspace);
      // Surface the rare case where the server refused to purge (path outside the managed root).
      if (purgeWorkspace && !res.workspacePurged) {
        setError(`任务记录已删除，但文件夹未删除（路径在受管目录之外）：${res.workspaceDir}`);
        setRuns((prev) => prev.filter((r) => r.id !== pendingDelete.id));
        setDeleting(false);
        return;
      }
      setRuns((prev) => prev.filter((r) => r.id !== pendingDelete.id));
      setPendingDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
    <aside
      className={`fixed inset-y-0 right-0 z-50 flex w-[360px] flex-col border-l border-cosmos-line bg-cosmos-panel shadow-popup transition-transform duration-200 ${
        open ? "translate-x-0" : "translate-x-full"
      }`}
    >
      <header className="flex items-center justify-between border-b border-cosmos-line px-4 py-3">
        <div>
          <h2 className="text-sm font-bold tracking-tight text-cosmos-ink">历史任务</h2>
          <p className="text-[11px] text-cosmos-muted">{runs.length} 个任务 · 点任务卡回到它的画板</p>
        </div>
        <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">
          ✕
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {runs.length === 0 ? (
          <p className="px-2 py-8 text-center text-xs text-cosmos-muted">
            还没有任务记录 —— 在画布上组队派一个任务，它就会出现在这里
          </p>
        ) : (
          <ul className="space-y-2.5">
            {runs.map((run) => {
              const st = STATUS[run.status];
              const { done, total } = progressOf(run);
              const active = run.id === activeRunId;
              const resumable = RESUMABLE.has(run.status);
              return (
                <li
                  key={run.id}
                  className={`rounded-xl border bg-cosmos-panel p-3 transition ${
                    active ? "border-cosmos-accent" : "border-cosmos-line hover:border-cosmos-accent/40"
                  }`}
                >
                  <div className="mb-1 flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-cosmos-ink">
                      {run.team.name}
                    </span>
                    <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${st.cls}`}>
                      {st.label}
                    </span>
                  </div>

                  <p className="mb-2 line-clamp-2 text-[11px] leading-relaxed text-cosmos-muted" title={run.objective}>
                    {run.objective || "（无目标描述）"}
                  </p>

                  <div className="mb-2.5 flex items-center gap-2 text-[10px] text-cosmos-muted">
                    <span className="rounded bg-cosmos-bg px-1.5 py-0.5">
                      {run.mode === "scrum" ? "Scrum" : "Workflow"}
                    </span>
                    {total > 0 && (
                      <span>
                        {run.mode === "scrum" ? "Sprint" : "任务"} {done}/{total}
                      </span>
                    )}
                    <span className="ml-auto">{timeAgo(run.updatedAt)}</span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => onOpenRun(run)}
                      className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
                        active
                          ? "border border-cosmos-accent text-cosmos-accent"
                          : "border border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
                      }`}
                    >
                      {active ? "已在画布" : "查看"}
                    </button>
                    {resumable && (
                      <button
                        onClick={() => onContinueRun(run)}
                        className="flex-1 rounded-lg bg-cosmos-accent px-2 py-1.5 text-xs font-semibold text-white transition hover:opacity-90"
                        title={
                          run.status === "paused"
                            ? "从暂停处继续"
                            : "重新打开：保留已完成任务，其余按相同 workflow/scrum 续跑"
                        }
                      >
                        继续任务
                      </button>
                    )}
                    <button
                      onClick={() => askDelete(run)}
                      className="rounded-lg border border-cosmos-line px-2 py-1.5 text-xs text-cosmos-muted transition hover:border-cosmos-error hover:text-cosmos-error"
                      title="删除该任务（记录，或连同文件夹）"
                    >
                      删除
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>

      {/* Portalled to <body>: the aside's transition-transform makes it a containing block for
          position:fixed, which would clip this full-screen overlay to the 360px panel. Rendering
          into body guarantees the dialog is viewport-centred regardless of any transformed ancestor. */}
      {pendingDelete && createPortal(
        <div
          className="fixed inset-0 z-[70] grid place-items-center bg-black/40 p-4"
          onClick={() => !deleting && setPendingDelete(null)}
        >
          <div className="w-[440px] rounded-2xl bg-cosmos-panel p-5 shadow-popup" onClick={(e) => e.stopPropagation()}>
            <h2 className="mb-1 text-sm font-semibold text-cosmos-ink">删除任务</h2>
            <p className="mb-4 text-xs text-cosmos-muted">
              任务 <span className="font-medium text-cosmos-ink">「{pendingDelete.team.name}」</span> —— 请选择删除方式，
              两种都<span className="text-cosmos-error">不可撤销</span>。
            </p>

            {/* 选项 1：只删记录 —— 安全，保留文件 */}
            <div className="mb-3 rounded-xl border border-cosmos-line p-3">
              <div className="mb-1 text-xs font-semibold text-cosmos-ink">1 · 删除任务历史记录</div>
              <p className="mb-2.5 text-[11px] leading-relaxed text-cosmos-muted">
                仅从历史列表移除这条任务记录，磁盘上的工作区文件<span className="text-cosmos-ink">原样保留</span>。
              </p>
              <button
                onClick={() => runDelete(false)}
                disabled={deleting}
                className="rounded-lg border border-cosmos-line px-3 py-1.5 text-xs font-semibold text-cosmos-ink transition hover:bg-cosmos-bg disabled:opacity-50"
              >
                删除记录
              </button>
            </div>

            {/* 选项 2：彻底清空文件夹 —— 危险，需核对路径并打勾 */}
            <div className="mb-3 rounded-xl border border-cosmos-error/40 bg-cosmos-error/[0.03] p-3">
              <div className="mb-1 text-xs font-semibold text-cosmos-error">2 · 彻底清空任务文件夹</div>
              <p className="mb-2 text-[11px] leading-relaxed text-cosmos-muted">
                删除记录，并 <span className="text-cosmos-error">永久删除下面这个文件夹的全部内容</span>（释放磁盘）。
                删除前请务必核对路径，确认不是你其它的重要目录。
              </p>

              <div className="mb-2">
                <div className="mb-1 text-[10px] font-medium text-cosmos-muted">将被删除的文件夹：</div>
                <div className="max-h-20 overflow-auto rounded-lg border border-cosmos-line bg-cosmos-bg px-2.5 py-1.5">
                  {wsError ? (
                    <span className="text-[11px] text-cosmos-wait">无法读取路径（请重启应用以加载最新后端）</span>
                  ) : wsInfo === null ? (
                    <span className="text-[11px] text-cosmos-muted">读取路径中…</span>
                  ) : (
                    <code className="select-all break-all text-[11px] leading-relaxed text-cosmos-ink">
                      {wsInfo.workspaceDir}
                    </code>
                  )}
                </div>
              </div>

              {wsInfo && !wsInfo.exists && (
                <p className="mb-2 text-[11px] text-cosmos-muted">该文件夹当前不存在（可能已被清理），删除记录即可。</p>
              )}
              {wsInfo && !wsInfo.managed && (
                <p className="mb-2 rounded-lg border border-cosmos-wait/40 bg-cosmos-wait/5 px-2.5 py-1.5 text-[11px] text-cosmos-wait">
                  ⚠ 该路径在受管目录（~/.my-cosmos）之外，可能是你自己的项目文件夹。出于安全，不支持在这里一键删除，请手动清理。
                </p>
              )}
              {wsInfo?.managed && sharedSiblings > 0 && (
                <p className="mb-2 rounded-lg border border-cosmos-wait/40 bg-cosmos-wait/5 px-2.5 py-1.5 text-[11px] text-cosmos-wait">
                  ⚠ 该文件夹还被同队另外 {sharedSiblings} 个任务共用，清空会一并删掉它们的产物。
                </p>
              )}

              <label className="mb-2.5 flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={pathChecked}
                  onChange={(e) => setPathChecked(e.target.checked)}
                  disabled={!wsInfo?.managed}
                  className="mt-0.5"
                />
                <span className={`text-[11px] ${wsInfo?.managed ? "text-cosmos-ink" : "text-cosmos-muted"}`}>
                  我已检查上面的路径，确认可以删除
                </span>
              </label>

              <button
                onClick={() => runDelete(true)}
                disabled={deleting || !pathChecked || !wsInfo?.managed}
                className="rounded-lg bg-cosmos-error px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {deleting ? "删除中…" : "彻底删除文件夹"}
              </button>
            </div>

            {error && (
              <p className="mb-3 rounded-lg border border-cosmos-error/40 bg-cosmos-error/5 px-3 py-2 text-[11px] text-cosmos-error">
                {error}
              </p>
            )}

            <div className="flex justify-end">
              <button
                onClick={() => setPendingDelete(null)}
                disabled={deleting}
                className="rounded-lg border border-cosmos-line px-3 py-1.5 text-sm text-cosmos-ink transition hover:bg-cosmos-bg disabled:opacity-50"
              >
                取消
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
