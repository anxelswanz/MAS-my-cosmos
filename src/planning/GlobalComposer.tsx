// Global task composer (doc 07 §11.1): submit an objective, the Orchestrator Planner
// proposes a team + workflow. Optional hard constraint: force a specific lead. Output can
// go to the default team workspace or an existing folder the user picks (Codex-style).
import { useRef, useState } from "react";
import { pickFolder } from "../lib/api";
import type { Agent } from "../types";

type Mode = "workflow" | "scrum";

interface Props {
  agents: Agent[];
  onPlan: (objective: string, requiredLeadAgentId?: string, workspaceDir?: string, mode?: Mode) => Promise<void>;
  onClose: () => void;
}

export function GlobalComposer({ agents, onPlan, onClose }: Props) {
  const [objective, setObjective] = useState("");
  const [lead, setLead] = useState("");
  const [mode, setMode] = useState<Mode>("workflow");
  const [useExisting, setUseExisting] = useState(false);
  const [folder, setFolder] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only close on a backdrop click that also STARTED on the backdrop — otherwise a text
  // drag-select in the objective box that releases over the backdrop would close the dialog.
  const downOnBackdrop = useRef(false);

  async function browse() {
    const picked = await pickFolder().catch(() => null);
    if (picked) setFolder(picked);
  }

  async function plan() {
    const goal = objective.trim();
    if (!goal || busy) return;
    if (useExisting && !folder) {
      setError("请选择一个输出文件夹，或改用默认 workspace");
      return;
    }
    if (mode === "scrum" && agents.length < 3) {
      setError("Scrum 模式至少需要 3 个 agent（Planner / Generator / Evaluator）");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onPlan(goal, lead || undefined, useExisting ? folder : undefined, mode);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4"
      onMouseDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnBackdrop.current) onClose();
      }}
    >
      <div
        className="w-[520px] rounded-2xl bg-cosmos-panel p-5 shadow-popup"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-cosmos-ink">Plan a Team</h2>
          <button onClick={onClose} className="text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">✕</button>
        </div>

        <label className="mb-1 block text-xs font-semibold text-cosmos-muted">协作模式</label>
        <div className="mb-3 grid grid-cols-2 gap-2">
          {(["workflow", "scrum"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`rounded-xl border px-3 py-2.5 text-center text-sm font-semibold transition ${
                mode === m
                  ? "border-cosmos-accent bg-cosmos-accent/5 text-cosmos-accent"
                  : "border-cosmos-line text-cosmos-ink hover:bg-cosmos-bg"
              }`}
            >
              {m === "workflow" ? "Workflow" : "Scrum"}
            </button>
          ))}
        </div>
        {mode === "scrum" && (
          <p className="mb-3 rounded-lg bg-cosmos-bg px-2.5 py-1.5 text-[10px] text-cosmos-muted">
            Scrum：Planner 拆 Backlog→Sprints，Generator 与 Evaluator 先谈可执行验收合同，再构建→跑命令验收→迭代。至少 3 个 agent（当前池 {agents.length} 个）。
          </p>
        )}

        <label className="mb-1 block text-xs font-semibold text-cosmos-muted">目标</label>
        <textarea
          autoFocus
          className="mb-3 h-28 w-full resize-none rounded-xl border border-cosmos-line bg-cosmos-bg px-3 py-2 text-sm text-cosmos-ink outline-none focus:border-cosmos-accent"
          placeholder="描述你要完成的目标，Orchestrator 会自动组队并生成 Workflow…"
          value={objective}
          onChange={(e) => setObjective(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) plan();
          }}
        />

        <label className="mb-1 block text-xs font-semibold text-cosmos-muted">指定 Lead（可选硬约束）</label>
        <select
          className="mb-4 w-full rounded-lg border border-cosmos-line bg-cosmos-bg px-3 py-2 text-sm text-cosmos-ink outline-none focus:border-cosmos-accent"
          value={lead}
          onChange={(e) => setLead(e.target.value)}
        >
          <option value="">（不指定，交给 Orchestrator 自选）</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>

        <label className="mb-1 block text-xs font-semibold text-cosmos-muted">输出位置</label>
        <div className="mb-4 space-y-1.5 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" checked={!useExisting} onChange={() => setUseExisting(false)} />
            <span className="text-cosmos-ink">默认 team workspace</span>
            <span className="text-[10px] text-cosmos-muted">~/.my-cosmos/teams/&lt;team&gt;/workspace/</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={useExisting} onChange={() => setUseExisting(true)} />
            <span className="text-cosmos-ink">使用已有文件夹</span>
          </label>
          {useExisting && (
            <div className="flex items-center gap-2 pl-6">
              <input
                readOnly
                value={folder}
                placeholder="未选择"
                className="flex-1 rounded-lg border border-cosmos-line bg-cosmos-bg px-2 py-1 text-xs text-cosmos-ink"
              />
              <button
                onClick={browse}
                className="rounded-lg border border-cosmos-line px-2.5 py-1 text-xs text-cosmos-ink transition hover:bg-cosmos-bg"
              >
                浏览…
              </button>
            </div>
          )}
        </div>

        {error && <p className="mb-3 text-xs text-cosmos-error">⚠ {error}</p>}

        <button
          onClick={plan}
          disabled={!objective.trim() || busy}
          className="w-full rounded-lg bg-cosmos-accent py-2.5 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {busy ? "规划中…" : mode === "scrum" ? "Plan Backlog & Sprints" : "Plan Team & Workflow"}
        </button>
      </div>
    </div>
  );
}
