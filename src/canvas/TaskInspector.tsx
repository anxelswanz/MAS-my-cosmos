// Task inspector — edit a Workflow Task's title / assignee, or delete it (doc 07 §8.3).
// Editable only when the run is not running; edits go through the control API.
import { type TeamRun, type WorkflowTask } from "../lib/orchestration";

export function TaskInspector({
  task,
  members,
  editable,
  onEdit,
  onDelete,
  onClose,
}: {
  task: WorkflowTask;
  members: TeamRun["team"]["members"];
  editable: boolean;
  onEdit: (taskId: string, patch: Partial<WorkflowTask>) => void;
  onDelete: (taskId: string) => void;
  onClose: () => void;
}) {
  return (
    <aside className="absolute right-3 top-3 z-10 w-64 rounded-xl border border-cosmos-line bg-cosmos-panel p-3 shadow-popup">
      <div className="mb-2 flex items-center justify-between gap-2">
        <input
          className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1 py-0.5 text-sm font-semibold text-cosmos-ink hover:border-cosmos-line focus:border-cosmos-accent focus:outline-none disabled:opacity-70"
          value={task.title}
          disabled={!editable}
          onChange={(e) => onEdit(task.id, { title: e.target.value })}
        />
        <button onClick={onClose} className="shrink-0 text-cosmos-muted hover:text-cosmos-ink" aria-label="关闭">✕</button>
      </div>

      <label className="mb-1 block text-[10px] font-semibold text-cosmos-muted">负责人</label>
      <select
        className="mb-2 w-full rounded-md border border-cosmos-line bg-cosmos-bg px-2 py-1 text-xs disabled:opacity-50"
        value={task.assigneeAgentId}
        disabled={!editable}
        onChange={(e) => onEdit(task.id, { assigneeAgentId: e.target.value })}
      >
        {members.map((m) => (
          <option key={m.agentId} value={m.agentId}>{m.agentId.split("@")[0]}</option>
        ))}
      </select>

      {editable ? (
        <button
          onClick={() => onDelete(task.id)}
          className="mt-3 w-full rounded-md border border-cosmos-line py-1 text-xs text-cosmos-error transition hover:bg-cosmos-error/5"
        >
          删除任务
        </button>
      ) : (
        <p className="mt-2 text-[10px] text-cosmos-muted">运行中不可编辑，暂停后可改。</p>
      )}
    </aside>
  );
}
