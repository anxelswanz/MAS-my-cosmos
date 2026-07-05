# MyCosmos · v0.1.0 (M1 地基)

桌面端多智能体画布的最小闭环:**画布放圆圈 → 点击配置 → 对单个 agent 说话 → 看它实时干活**。
设计文档见 [`../Document/Doc v0.1.0`](../Document/Doc%20v0.1.0)。

## 跑起来

```bash
# 前置:Node、Rust(rustup)。首次需要装依赖
npm install

# 开发模式(打开桌面窗口,Rust 改动会热重编译)
npm run tauri dev
```

> 仅类型检查 / 前端构建:`npm run build`。仅编译后端:`cd src-tauri && cargo build`。

## v0.1.0 做了什么(对应实现步骤图 S0–S8)

| 步骤 | 落点 |
|------|------|
| S0 脚手架 | Tauri 2 + React/TS + Vite + Tailwind + React Flow |
| S1 存储层 | `src-tauri/src/storage.rs` — agent 配置存 `~/.my-cosmos/agents/{id}.json` |
| S2 画布 | `src/canvas/AgentNode.tsx` — 圆圈头像 + 状态光晕;`src/App.tsx` 里的 React Flow |
| S3 配置 popup | `src/config/ConfigPanel.tsx` — 编辑 backend/model/key/avatar/personality/memory |
| | `src-tauri/src/secrets.rs` — api_key 进 OS 钥匙串,不落 JSON |
| S4 Runtime | `src-tauri/src/runtime.rs` — 子进程 spawn / 监督 / 关停 |
| S5 adapter | 同上 — claude-code 用 `--output-format stream-json` 驱动,归一化成事件 |
| S6 指令下行 | `src/talk/TalkBar.tsx` → `talk_to_agent` 命令 |
| S7 事件上行 | Rust `emit("agent://event")` → `src/lib/api.ts` 的 `onAgentEvent` → 节点光晕/流式输出 |
| S8 打磨 | minimalism 主题(`tailwind.config.js` / `src/index.css`) |

## 边界(v0.1.0 故意不做)

- 只接入 **claude-code** 一个 backend(需本机有 `claude` CLI 在 PATH)。codex / astraea / raw-api 选了会提示未接入 —— 留给 M2 的 ACP 抽象。
- 没有组队 / workflow / 集体决策 / 演化(M3–M4)。
- agent 的 `id`(`name@team`)在创建时确定,重命名只改显示名。

## 数据落点

```
~/.my-cosmos/agents/{id}.json   # agent 配置(明文)
OS keychain (service=my-cosmos) # api_key
```
