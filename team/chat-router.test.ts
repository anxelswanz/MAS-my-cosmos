import { expect, test } from "bun:test";
import { groupByLinks, planChainFromMentions, routeChat, stripMentions, type RunView } from "./chat-router.ts";

const lead = "lead@cosmos";
const worker = "worker@cosmos";
const helper = "helper@cosmos";

function view(tasks: RunView["tasks"], members = [lead, worker]): RunView {
  return { memberAgentIds: new Set(members), tasks };
}

test("@busy agent → queue a message AND report status", () => {
  const run = view([{ id: "a", assigneeAgentId: lead, status: "running" }]);
  const actions = routeChat(
    { body: "@lead 进度如何？记得加上单元测试", mentions: [{ name: "lead", agentId: lead }] },
    run,
  );
  expect(actions.map((a) => a.type)).toEqual(["message", "status"]);
  const msg = actions[0];
  expect(msg.type === "message" && msg.text).toBe("进度如何？记得加上单元测试");
});

test("@busy agent with only a mention → just status (no empty message)", () => {
  const run = view([{ id: "a", assigneeAgentId: lead, status: "running" }]);
  const actions = routeChat({ body: "@lead", mentions: [{ name: "lead", agentId: lead }] }, run);
  expect(actions.map((a) => a.type)).toEqual(["status"]);
});

test("@idle agent, no keyword → a fresh independent task carrying the instruction", () => {
  const run = view([{ id: "a", assigneeAgentId: lead, status: "completed", completedAt: 1 }]);
  const actions = routeChat(
    { body: "@helper 去调研竞品定价", mentions: [{ name: "helper", agentId: helper }] },
    run,
  );
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ type: "new_task", agentId: helper, instructions: "去调研竞品定价" });
});

test("@idle agent + join keyword + a running task → assist the current task", () => {
  const run = view([{ id: "a", assigneeAgentId: lead, status: "running" }]);
  const actions = routeChat(
    { body: "@helper 一起搞这个", mentions: [{ name: "helper", agentId: helper }] },
    run,
  );
  expect(actions[0]).toMatchObject({ type: "join", agentId: helper, assistTaskId: "a" });
});

test("handoff: @A 交接给 @B → B gets a task depending on A's latest task", () => {
  const run = view(
    [
      { id: "a", assigneeAgentId: lead, status: "completed", completedAt: 10 },
      { id: "old", assigneeAgentId: worker, status: "completed", completedAt: 1 },
    ],
    [lead, worker],
  );
  const actions = routeChat(
    {
      body: "@lead 把结果交接给 @worker",
      mentions: [
        { name: "lead", agentId: lead },
        { name: "worker", agentId: worker },
      ],
    },
    run,
  );
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ type: "handoff", agentId: worker, dependsOnTaskId: "a" });
});

test("mentions with no resolved agentId are ignored", () => {
  const run = view([]);
  const actions = routeChat({ body: "@ghost do it", mentions: [{ name: "ghost", agentId: "" }] }, run);
  expect(actions).toEqual([]);
});

test("stripMentions leaves clean instruction text", () => {
  expect(stripMentions("@lead 去做 X 然后 @worker", [
    { name: "lead", agentId: lead },
    { name: "worker", agentId: worker },
  ])).toBe("去做 X 然后");
});

test("groupByLinks: no links → every agent is its own group", () => {
  expect(groupByLinks([lead, worker, helper], [])).toEqual([[lead], [worker], [helper]]);
});

test("groupByLinks: a connected pair shares one group, others stay singletons", () => {
  const groups = groupByLinks([lead, worker, helper], [[lead, worker]]);
  expect(groups).toContainEqual([lead, worker]);
  expect(groups).toContainEqual([helper]);
  expect(groups).toHaveLength(2);
});

test("groupByLinks: transitive links merge into one cluster", () => {
  const groups = groupByLinks([lead, worker, helper], [[lead, worker], [worker, helper]]);
  expect(groups).toHaveLength(1);
  expect(groups[0].sort()).toEqual([lead, worker, helper].sort());
});

test("groupByLinks: links to non-mentioned agents are ignored", () => {
  expect(groupByLinks([lead], [[lead, "stranger@cosmos"]])).toEqual([[lead]]);
});

test("planChainFromMentions: @A do-X 然后发给 @B do-Y → an ordered A→B chain", () => {
  const steps = planChainFromMentions({
    body: "@lead 帮我写首诗 然后发给@worker 评价",
    mentions: [
      { name: "lead", agentId: lead },
      { name: "worker", agentId: worker },
    ],
  });
  expect(steps).toHaveLength(2);
  expect(steps[0]).toMatchObject({ agentId: lead, instructions: "帮我写首诗" });
  expect(steps[1]).toMatchObject({ agentId: worker, instructions: "评价" });
});

test("planChainFromMentions: single mention → single step", () => {
  const steps = planChainFromMentions({ body: "@lead 写个总结", mentions: [{ name: "lead", agentId: lead }] });
  expect(steps).toEqual([{ agentId: lead, name: "lead", instructions: "写个总结" }]);
});
