// Workflow layer for the unified canvas. Given an active run id it polls the Orchestrator
// and produces the Team Frame + (in Workflow view) the Task DAG + dependency edges, plus
// edit handlers. Two things make it "intuitive" (Q25/Q26):
//   • Dual view — Overview (members + progress) vs Workflow (full DAG). Data is identical;
//     only the rendering differs.
//   • Stable, pinnable layout — task positions are persisted per run. Auto-layout runs once
//     for a new task; a task the user drags becomes "pinned". Polling/edits never move
//     nodes, so the canvas doesn't jump. "整理布局" re-flows unpinned nodes; "全部重新布局"
//     re-flows everything and clears pins.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MarkerType, type Connection, type Edge, type Node } from "@xyflow/react";
import { orchestration, type TeamRun, type WorkflowTask } from "../lib/orchestration";
import { layoutWorkflow } from "../planning/workflow-layout";
import { AGENT_H, AGENT_W, boundsOf, type Rect } from "./frameBounds";
import type { Agent } from "../types";

const TASK_W = 224;
const HEADER = 60;
const DEFAULT_ORIGIN = { x: 1000, y: 40 };

export type WorkflowView = "overview" | "workflow";

const EDITABLE: TeamRun["status"][] = ["draft", "planning", "awaiting_approval", "paused"];
const PFX = "wf:";
const strip = (id: string) => id.slice(PFX.length);

interface Pos {
  x: number;
  y: number;
}
interface LayoutState {
  origin: Pos;
  positions: Record<string, Pos>; // absolute canvas positions per task id
  pinned: string[]; // tasks the user moved by hand
}

const storeKey = (runId: string) => `mycosmos-wf-layout-${runId}`;

function loadLayout(runId: string): LayoutState | null {
  try {
    const raw = localStorage.getItem(storeKey(runId));
    return raw ? (JSON.parse(raw) as LayoutState) : null;
  } catch {
    return null;
  }
}
function saveLayout(runId: string, state: LayoutState): void {
  try {
    localStorage.setItem(storeKey(runId), JSON.stringify(state));
  } catch {
    /* storage full / unavailable — positions just won't persist */
  }
}

/** Place the workflow to the right of the member agents so the Frame relates to them. */
function anchorFor(run: TeamRun, agentsById: Map<string, Agent>): Pos {
  const members = run.team.members
    .map((m) => agentsById.get(m.agentId))
    .filter((a): a is Agent => !!a);
  if (members.length === 0) return DEFAULT_ORIGIN;
  const maxX = Math.max(...members.map((a) => a.x));
  const minY = Math.min(...members.map((a) => a.y));
  return { x: maxX + 320, y: minY };
}

/** Fill in positions for any task without one (auto-layout, offset by origin). */
function ensurePositions(run: TeamRun, state: LayoutState): LayoutState {
  const laid = layoutWorkflow(run.workflow.tasks).nodes;
  const byId = new Map(laid.map((n) => [n.id, n]));
  const positions = { ...state.positions };
  let changed = false;
  for (const t of run.workflow.tasks) {
    if (!positions[t.id]) {
      const l = byId.get(t.id);
      positions[t.id] = { x: state.origin.x + (l?.x ?? 0), y: state.origin.y + HEADER + (l?.y ?? 0) };
      changed = true;
    }
  }
  return changed ? { ...state, positions } : state;
}

// The frame WRAPS the team: its bounds always cover the member agents, plus (in Workflow
// view) the task DAG. So agents and workflow live inside one container, not side-by-side.
function frameBounds(state: LayoutState, run: TeamRun, view: WorkflowView, agentsById: Map<string, Agent>) {
  const rects: Rect[] = [];
  for (const m of run.team.members) {
    const a = agentsById.get(m.agentId);
    if (a) rects.push({ x: a.x, y: a.y, w: AGENT_W, h: AGENT_H });
  }
  if (view === "workflow") {
    for (const t of run.workflow.tasks) {
      const p = state.positions[t.id];
      if (p) rects.push({ x: p.x, y: p.y, w: TASK_W, h: 96 });
    }
  }
  const fallback = { x: state.origin.x, y: state.origin.y, width: TASK_W, height: 96 };
  return boundsOf(rects, fallback);
}

function buildFlow(
  run: TeamRun,
  state: LayoutState,
  view: WorkflowView,
  agentsById: Map<string, Agent>,
): { nodes: Node[]; edges: Edge[] } {
  const b = frameBounds(state, run, view, agentsById);
  const done = run.workflow.tasks.filter((t) => t.status === "completed").length;
  const frame: Node = {
    id: `${PFX}frame`,
    type: "teamFrame",
    position: { x: b.x, y: b.y },
    // The frame is DERIVED from the agent positions (it wraps them) — dragging it doesn't
    // move an independent rectangle. Instead App.tsx's persistPosition treats a frame drag
    // as "translate every member (+ this run's task layout) by the same delta", so the
    // recomputed bounds land exactly where the header was dropped. See translateWorkflow
    // below for the task-layout half of that.
    draggable: true,
    selectable: false,
    deletable: false,
    zIndex: 0,
    data: {
      view,
      width: b.width,
      height: b.height,
      teamName: run.team.name,
      lead: run.team.leadAgentId,
      status: run.status,
      members: run.team.members.map((m) => ({ name: m.agentId.split("@")[0], role: m.role })),
      progress: { done, total: run.workflow.tasks.length },
    },
  };

  if (view === "overview") return { nodes: [frame], edges: [] };

  const tasks: Node[] = run.workflow.tasks.map((task) => ({
    id: `${PFX}${task.id}`,
    type: "task",
    position: state.positions[task.id] ?? { x: state.origin.x, y: state.origin.y + HEADER },
    data: { task },
    zIndex: 1,
  }));

  const proposed = run.proposedMembers ?? [];
  const candidates: Node[] = proposed.map((m, i) => ({
    id: `${PFX}cand:${m.tentativeId}`,
    type: "proposedAgent",
    position: { x: state.origin.x + i * 210, y: b.y + b.height + 16 },
    data: { member: m },
    draggable: false,
    selectable: false,
    zIndex: 1,
  }));

  const byId = new Map(run.workflow.tasks.map((t) => [t.id, t]));
  const edges: Edge[] = [];
  for (const t of run.workflow.tasks) {
    for (const dep of t.dependsOn) {
      if (byId.has(dep)) {
        edges.push({
          id: `${PFX}${dep}->${t.id}`,
          source: `${PFX}${dep}`,
          target: `${PFX}${t.id}`,
          markerEnd: { type: MarkerType.ArrowClosed },
          animated: byId.get(t.id)?.status === "running",
        });
      }
    }
  }
  return { nodes: [frame, ...tasks, ...candidates], edges };
}

interface MsgEdge {
  source: string;
  target: string;
}

// Edges BETWEEN AGENTS (shown in both views). Two distinct semantics (per design):
//   • solid arrow  = workflow dependency — A must finish & hand off before B starts.
//     Derived by projecting the task DAG onto assignees.
//   • dashed arrow = communication channel — an agent sent a directed message to another
//     (not an ordering constraint). Derived from the run's message events, deduped.
function agentEdges(run: TeamRun, messages: MsgEdge[]): Edge[] {
  const assignee = new Map(run.workflow.tasks.map((t) => [t.id, t.assigneeAgentId]));
  const edges: Edge[] = [];
  const seen = new Set<string>();

  for (const t of run.workflow.tasks) {
    for (const dep of t.dependsOn) {
      const src = assignee.get(dep);
      const tgt = t.assigneeAgentId;
      if (!src || src === tgt) continue;
      const id = `dep:${src}->${tgt}`;
      if (seen.has(id)) continue;
      seen.add(id);
      edges.push({
        id,
        source: src,
        target: tgt,
        markerEnd: { type: MarkerType.ArrowClosed },
        style: { stroke: "#5A5F8C" },
        animated: t.status === "running",
      });
    }
  }

  // A dependency edge already expresses "A → B"; a same-direction communication edge is
  // redundant noise, so only keep dashed edges that add a NEW relationship.
  const depPairs = new Set(edges.map((e) => `${e.source}->${e.target}`));
  const msgSeen = new Set<string>();
  messages.forEach((m, i) => {
    if (m.source === m.target) return;
    if (depPairs.has(`${m.source}->${m.target}`)) return;
    const id = `msg:${m.source}->${m.target}`;
    if (msgSeen.has(id)) return;
    msgSeen.add(id);
    edges.push({
      id,
      source: m.source,
      target: m.target,
      markerEnd: { type: MarkerType.ArrowClosed },
      style: { stroke: "#38D39F", strokeDasharray: "5 4" },
      animated: i === messages.length - 1, // highlight the most recent communication
    });
  });
  return edges;
}

export function useWorkflowLayer(
  runId: string | null,
  view: WorkflowView,
  agentsById: Map<string, Agent>,
) {
  const [run, setRun] = useState<TeamRun | null>(null);
  const [layout, setLayout] = useState<LayoutState | null>(null);
  const [messages, setMessages] = useState<MsgEdge[]>([]); // communication edges (dashed)
  const msgSince = useRef(0);

  // Poll communication events for this run → dashed agent edges (accumulate over the run).
  useEffect(() => {
    if (!runId) {
      setMessages([]);
      msgSince.current = 0;
      return;
    }
    let alive = true;
    const tick = async () => {
      try {
        const evs = await orchestration.events(msgSince.current);
        if (!alive || evs.length === 0) return;
        msgSince.current = evs[evs.length - 1].seq;
        const pairs = evs
          .filter((e) => e.runId === runId && e.kind === "message" && e.actor && e.target)
          .map((e) => ({ source: e.actor as string, target: e.target as string }));
        if (pairs.length) setMessages((prev) => [...prev, ...pairs]);
      } catch {
        /* transient */
      }
    };
    void tick();
    const timer = setInterval(tick, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [runId]);

  useEffect(() => {
    if (!runId) {
      setRun(null);
      setLayout(null);
      return;
    }
    let alive = true;
    const tick = async () => {
      try {
        const r = await orchestration.getRun(runId);
        if (alive) {
          setRun((prev) =>
            prev && prev.updatedAt === r.updatedAt && prev.workflow.version === r.workflow.version ? prev : r,
          );
        }
      } catch {
        /* transient */
      }
    };
    void tick();
    const timer = setInterval(tick, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [runId]);

  // Establish / grow the persisted layout as the run and its tasks appear.
  useEffect(() => {
    if (!runId || !run) return;
    setLayout((prev) => {
      const base: LayoutState = prev ?? loadLayout(runId) ?? {
        origin: anchorFor(run, agentsById),
        positions: {},
        pinned: [],
      };
      const next = ensurePositions(run, base);
      if (next !== base || !prev) saveLayout(runId, next);
      return next;
    });
    // agentsById intentionally omitted: the origin is fixed once so moving agents later
    // never drags the whole DAG around.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, run]);

  const editable = !!run && EDITABLE.includes(run.status);

  const commit = useCallback(
    async (tasks: WorkflowTask[]) => {
      if (!runId) return;
      const updated = await orchestration.updateWorkflow(runId, tasks).catch(() => null);
      if (updated) setRun(updated);
    },
    [runId],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      if (!run || !editable || !c.source || !c.target || c.source === c.target) return;
      const src = strip(c.source);
      const tgt = strip(c.target);
      void commit(run.workflow.tasks.map((t) => (t.id === tgt && !t.dependsOn.includes(src) ? { ...t, dependsOn: [...t.dependsOn, src] } : t)));
    },
    [run, editable, commit],
  );

  const onEdgesDelete = useCallback(
    (deleted: Edge[]) => {
      if (!run || !editable) return;
      const drop = new Map<string, Set<string>>();
      for (const e of deleted) {
        const tgt = strip(e.target);
        if (!drop.has(tgt)) drop.set(tgt, new Set());
        drop.get(tgt)!.add(strip(e.source));
      }
      void commit(run.workflow.tasks.map((t) => (drop.has(t.id) ? { ...t, dependsOn: t.dependsOn.filter((d) => !drop.get(t.id)!.has(d)) } : t)));
    },
    [run, editable, commit],
  );

  const onNodesDelete = useCallback(
    (deleted: Node[]) => {
      if (!run || !editable) return;
      const ids = new Set(deleted.filter((n) => n.id.startsWith(PFX) && n.id !== `${PFX}frame`).map((n) => strip(n.id)));
      if (ids.size === 0) return;
      void commit(run.workflow.tasks.filter((t) => !ids.has(t.id)).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => !ids.has(d)) })));
    },
    [run, editable, commit],
  );

  const editTask = useCallback(
    (taskId: string, patch: Partial<WorkflowTask>) => {
      if (!run) return;
      void commit(run.workflow.tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t)));
    },
    [run, commit],
  );

  const removeTask = useCallback(
    (taskId: string) => {
      if (!run || !editable) return;
      void commit(
        run.workflow.tasks.filter((t) => t.id !== taskId).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== taskId) })),
      );
    },
    [run, editable, commit],
  );

  // Add a fresh task (assigned to the lead by default) — user then edits it in the inspector.
  const addTask = useCallback(() => {
    if (!run || !editable) return;
    const base = "task";
    let n = run.workflow.tasks.length + 1;
    const ids = new Set(run.workflow.tasks.map((t) => t.id));
    while (ids.has(`${base}-${n}`)) n++;
    const task: WorkflowTask = {
      id: `${base}-${n}`,
      title: `新任务 ${n}`,
      instructions: "",
      assigneeAgentId: run.team.leadAgentId,
      dependsOn: [],
      decision: "fa",
      status: "pending",
    };
    void commit([...run.workflow.tasks, task]);
  }, [run, editable, commit]);

  // A task dragged by hand → record its position and pin it (Q26).
  const onNodeDragStop = useCallback(
    (id: string, pos: Pos) => {
      if (!runId || !id.startsWith(PFX) || id === `${PFX}frame`) return;
      const taskId = strip(id);
      setLayout((prev) => {
        if (!prev) return prev;
        const next: LayoutState = {
          ...prev,
          positions: { ...prev.positions, [taskId]: pos },
          pinned: prev.pinned.includes(taskId) ? prev.pinned : [...prev.pinned, taskId],
        };
        saveLayout(runId, next);
        return next;
      });
    },
    [runId],
  );

  // 整理布局 — re-flow only the unpinned tasks (keep the ones the user placed).
  const relayout = useCallback(() => {
    if (!runId || !run) return;
    setLayout((prev) => {
      if (!prev) return prev;
      const laid = layoutWorkflow(run.workflow.tasks).nodes;
      const byId = new Map(laid.map((n) => [n.id, n]));
      const positions = { ...prev.positions };
      for (const t of run.workflow.tasks) {
        if (!prev.pinned.includes(t.id)) {
          const l = byId.get(t.id);
          positions[t.id] = { x: prev.origin.x + (l?.x ?? 0), y: prev.origin.y + HEADER + (l?.y ?? 0) };
        }
      }
      const next = { ...prev, positions };
      saveLayout(runId, next);
      return next;
    });
  }, [runId, run]);

  // The frame's header was dragged by (dx, dy) — shift the whole persisted task layout
  // (origin + every task's position) by the same amount so the DAG moves with the team
  // instead of being left behind (or snapped back on the next recompute of frame bounds).
  const translateWorkflow = useCallback(
    (dx: number, dy: number) => {
      if (!runId) return;
      setLayout((prev) => {
        if (!prev) return prev;
        const positions = Object.fromEntries(
          Object.entries(prev.positions).map(([id, p]) => [id, { x: p.x + dx, y: p.y + dy }]),
        );
        const next: LayoutState = { ...prev, origin: { x: prev.origin.x + dx, y: prev.origin.y + dy }, positions };
        saveLayout(runId, next);
        return next;
      });
    },
    [runId],
  );

  // 全部重新布局 — re-flow everything and clear all pins.
  const relayoutAll = useCallback(() => {
    if (!runId || !run) return;
    setLayout((prev) => {
      const origin = prev?.origin ?? anchorFor(run, agentsById);
      const laid = layoutWorkflow(run.workflow.tasks).nodes;
      const byId = new Map(laid.map((n) => [n.id, n]));
      const positions: Record<string, Pos> = {};
      for (const t of run.workflow.tasks) {
        const l = byId.get(t.id);
        positions[t.id] = { x: origin.x + (l?.x ?? 0), y: origin.y + HEADER + (l?.y ?? 0) };
      }
      const next: LayoutState = { origin, positions, pinned: [] };
      saveLayout(runId, next);
      return next;
    });
  }, [runId, run, agentsById]);

  const { nodes, edges } = useMemo(() => {
    if (!run || !layout) return { nodes: [], edges: [] };
    const base = buildFlow(run, layout, view, agentsById);
    // Agent↔agent edges (solid dependency + dashed communication) only make sense in Overview —
    // Workflow is a focus mode that hides every agent icon (App.tsx), so an edge between two
    // agent nodes that no longer exist would just be dead weight.
    const edges = view === "overview" ? [...base.edges, ...agentEdges(run, messages)] : base.edges;
    return { nodes: base.nodes, edges };
  }, [run, layout, view, messages, agentsById]);

  return {
    run,
    editable,
    nodes,
    edges,
    onConnect,
    onEdgesDelete,
    onNodesDelete,
    onNodeDragStop,
    translateWorkflow,
    editTask,
    addTask,
    removeTask,
    relayout,
    relayoutAll,
    isWorkflowNodeId: (id: string) => id.startsWith(PFX),
    isFrameId: (id: string) => id === `${PFX}frame`,
    stripPrefix: strip,
  };
}
