import { expect, test } from "bun:test";
import { layoutWorkflow, taskDepths } from "./workflow-layout.ts";
import type { WorkflowTask } from "../lib/orchestration";

function task(id: string, dependsOn: string[] = []): WorkflowTask {
  return { id, title: id, instructions: "", assigneeAgentId: "a@t", dependsOn, decision: "fa", status: "pending" };
}

test("depths follow the longest dependency path", () => {
  const d = taskDepths([task("a"), task("b", ["a"]), task("c", ["b"]), task("d", ["a"])]);
  expect(d.get("a")).toBe(0);
  expect(d.get("b")).toBe(1);
  expect(d.get("c")).toBe(2);
  expect(d.get("d")).toBe(1);
});

test("layout puts deeper tasks further right and stacks same-layer tasks", () => {
  const { nodes, edges } = layoutWorkflow([task("a"), task("b", ["a"]), task("c", ["a"])]);
  const at = (id: string) => nodes.find((n) => n.id === id)!;
  expect(at("a").x).toBe(0);
  expect(at("b").x).toBe(at("c").x); // same layer
  expect(at("b").y).not.toBe(at("c").y); // stacked
  expect(edges.map((e) => e.id).sort()).toEqual(["a->b", "a->c"]);
});

test("a dependency cycle does not hang the layout", () => {
  const { nodes } = layoutWorkflow([task("a", ["b"]), task("b", ["a"])]);
  expect(nodes).toHaveLength(2);
});
