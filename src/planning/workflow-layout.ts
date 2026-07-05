// Pure DAG layout for a Workflow (doc 07 §10.3): left→right by dependency depth,
// tasks in the same layer stacked vertically. No React Flow imports here so it stays
// unit-testable; the canvas turns these positions into nodes/edges.
import type { WorkflowTask } from "../lib/orchestration";

export interface LaidOutNode {
  id: string;
  x: number;
  y: number;
}

export interface LaidOutEdge {
  id: string;
  source: string;
  target: string;
}

export interface WorkflowLayout {
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
}

const COL = 260;
const ROW = 130;

/** Longest-path depth per task (max over dependencies + 1); roots are depth 0. */
export function taskDepths(tasks: WorkflowTask[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const compute = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard — layout stays finite
    visiting.add(id);
    const task = byId.get(id);
    const deps = task?.dependsOn.filter((d) => byId.has(d)) ?? [];
    const d = deps.length === 0 ? 0 : Math.max(...deps.map(compute)) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };

  for (const t of tasks) compute(t.id);
  return depth;
}

export function layoutWorkflow(tasks: WorkflowTask[]): WorkflowLayout {
  const depth = taskDepths(tasks);
  const perLayer = new Map<number, number>(); // layer → count placed so far

  const nodes: LaidOutNode[] = tasks.map((t) => {
    const d = depth.get(t.id) ?? 0;
    const row = perLayer.get(d) ?? 0;
    perLayer.set(d, row + 1);
    return { id: t.id, x: d * COL, y: row * ROW };
  });

  const ids = new Set(tasks.map((t) => t.id));
  const edges: LaidOutEdge[] = [];
  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (ids.has(dep)) edges.push({ id: `${dep}->${t.id}`, source: dep, target: t.id });
    }
  }
  return { nodes, edges };
}
