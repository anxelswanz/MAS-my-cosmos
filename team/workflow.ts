import type { TeamRun, WorkflowTask } from "./orchestration-types.ts";

export function validateWorkflow(run: TeamRun): string[] {
  const issues: string[] = [];
  const taskIds = new Set<string>();
  const duplicateIds = new Set<string>();

  for (const task of run.workflow.tasks) {
    if (taskIds.has(task.id)) duplicateIds.add(task.id);
    taskIds.add(task.id);
  }
  for (const id of duplicateIds) issues.push(`workflow contains duplicate task id ${id}`);

  // Proposed (unconfirmed) members are valid assignees for editing/preview; approval
  // separately requires there be no unresolved proposed members.
  const memberIds = new Set([
    ...run.team.members.map((member) => member.agentId),
    ...(run.proposedMembers ?? []).map((p) => p.tentativeId),
  ]);
  for (const task of run.workflow.tasks) {
    for (const dependency of task.dependsOn) {
      if (!taskIds.has(dependency)) {
        issues.push(`task ${task.id} depends on missing task ${dependency}`);
      }
    }
    if (!memberIds.has(task.assigneeAgentId)) {
      issues.push(`task ${task.id} is assigned to non-member ${task.assigneeAgentId}`);
    }
  }

  if (issues.length === 0 && hasCycle(run.workflow.tasks)) {
    issues.push("workflow contains a dependency cycle");
  }
  return issues;
}

export function readyTasks(tasks: WorkflowTask[]): WorkflowTask[] {
  const completed = new Set(
    tasks.filter((task) => task.status === "completed").map((task) => task.id),
  );
  return tasks.filter(
    (task) =>
      (task.status === "pending" || task.status === "ready") &&
      task.dependsOn.every((dependency) => completed.has(dependency)),
  );
}

function hasCycle(tasks: WorkflowTask[]): boolean {
  const dependencies = new Map(tasks.map((task) => [task.id, task.dependsOn]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(id: string): boolean {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  }

  return tasks.some((task) => visit(task.id));
}
