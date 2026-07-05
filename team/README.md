# Team MCP Server（v0.1.0 地基）

MyCosmos 托管的 **Team MCP server**：把「环境媒介式团队通信」（registry + 文件邮箱）暴露成 MCP 工具，任何 MCP-capable 的 agent（astraea / claude-code / codex）挂上它 + 注入身份就能组队通信，**零源码改动**。

## 组成

| 文件 | 职责 |
|------|------|
| `types.ts` | 数据模型：`Registry` / `Member` / `Message` / `StructuredMessage` |
| `store.ts` | 文件后端：`registry.json` + `inboxes/{name}.json`，`proper-lockfile` 保证多进程并发写不丢消息 |
| `mcp-server.ts` | `createTeamServer({store, session, agentName})` → 暴露 4 个工具 |
| `server.ts` | stdio 入口；身份走环境变量，一份二进制服务所有 agent |

## 工具

通信 / 拓扑：
- `send_message(to, summary?, message)` — 发给队友名或 `*` 广播（贵，慎用）。纯文本必须带 5–10 词 `summary`；控制流（shutdown/plan）走结构化 `message` 对象，且不可广播。
- `receive_messages()` — 拉自己未读并标记已读。
- `list_peers()` — 团队名册（谁在、什么角色）。
- `get_registry()` — 完整拓扑 `registry.json`。

记忆（cosmos 控制，agent 决定写什么、cosmos 钉死存哪/读回）：
- `remember(name, type, summary, body)` — 存**私有**记忆到 `<root>/agents/{id}/memory/`（同名更新去重）。
- `recall(query)` — 关键词搜私有记忆。
- `team_remember(...)` / `team_recall(query)` — 同上，作用于**团队**记忆 `<root>/teams/{session}/memory/`。

> 记忆格式 = markdown + frontmatter（type: user/feedback/project/reference）+ `MEMORY.md` 索引。
> cosmos spawn agent 时会把私有/团队 `MEMORY.md` 索引注入 prompt（确定性 recall），并设 `ASTRAEA_DISABLE_MEMORY_EXTRACT=1` 关掉 astraea 原生自动提取，使 cosmos 记忆成唯一来源。

## 数据落点

```
$MYCOSMOS_TEAM_DIR (默认 ~/.my-cosmos)/teams/{session}/
├── registry.json
└── inboxes/{agentName}.json
```

## 接入方式

两种传输都提供，身份注入机制不同：

### A. HTTP（选定方案，推荐）— 身份走 URL 路径

MyCosmos 托管**一个** HTTP server，所有 agent 连同一个端点，`/mcp/<session>/<agentName>` 的路径携带身份。启动：

```bash
npm run team:serve        # = bun team/http-entry.ts，默认 127.0.0.1:8787
# 或由桌面 app 启动时自动拉起（src-tauri/src/lib.rs::start_team_mcp_server）
```

每个 agent 在 astraea 里注册自己的 URL（身份在路径里，无需 per-agent env）：

```bash
astraea mcp add --transport http team \
  http://127.0.0.1:8787/mcp/create-auth/researcher
```

> 解决了 stdio 方案的身份阻塞：astraea 的 stdio MCP 子进程不继承父进程 env，无法按 agent 注入身份；HTTP 把身份放进 URL 路径，一个 server 服务全队，MyCosmos 也天然看到每条调用。

### B. stdio（备用）— 身份走环境变量

```bash
astraea mcp add --transport stdio \
  -e MYCOSMOS_TEAM_SESSION=create-auth -e MYCOSMOS_AGENT_NAME=researcher \
  team "bun /abs/path/to/app/team/server.ts"
```

> 环境变量是身份，必填。`MYCOSMOS_TEAM_DIR` 可选覆盖根目录。

## 测试

```bash
npm test          # = bun test team/
```

覆盖：registry 建读 / 同名去重、邮箱收发 / summary 校验 / 结构化不可广播 / 广播 / markRead / **并发不丢消息**、MCP 工具行为、**真实 stdio 跨进程收发**。

## 待办（后续设计敲定后接）

- MyCosmos 侧 spawn astraea peer 进程 + `astraea mcp add` 自动化 + 身份注入。
- MyCosmos fs-watch team 目录 → 渲染画布圆圈/DAG/光晕。
- 生命周期便捷工具（idle 自报、shutdown 握手）——目前用结构化 `send_message` 已可表达。
- DAG 数据结构与执行、决策机制 FA/CR 落地。
