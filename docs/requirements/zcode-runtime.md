# 调研：用 ZCode 代替 Claude Code 作为 agent 执行环境

> 2026-12-21，用户在主入口提出（input #22831）。调研对象是智谱 Z.ai 官方的 [ZCode](https://github.com/zai-org/ZCode)（Apache-2.0）。资料来自它的 GitHub 源码与文档，**没有在本机安装或运行**；Flagship 一侧逐项核对过代码。

## 1. 结论（先看这里）

**不建议整体替换；可行性中偏低。**

ZCode 单个会话的能力和 Claude Code 接近：多协议模型、MCP、resume、skills / hooks、全自动模式都有。但 Flagship 依赖的并不是「一个 coding agent」，而是 Claude Code 的**后台会话守护进程**和**跨会话 SendMessage**。这两块 ZCode 都没有，换过去等于在 Flagship 里重写会话层：守护、状态机、消息总线、按会话注入配置。

如果目的是**用 GLM 等非 Anthropic 模型**，现有的 Model Provider 已经能让 Claude Code 接 GLM（P-1 / D-26 做过），不需要换执行环境。

## 2. Flagship 依赖 Claude Code 的哪些能力

| 能力 | Flagship 怎么用 | 关键代码 | 替换难度 |
|---|---|---|---|
| 后台守护会话 | `claude --bg` 启动，`agents --json` 查状态，`attach` 接终端，`stop` 停止 | `session/claudeCli.ts`、`session/ptyHub.ts`、`controller/claudeRuntime.ts` | 高 |
| 会话状态（idle / busy / waiting / dormant） | 取 `agents --json` 的 status；从 `~/.claude/daemon.log` 区分回收和崩溃 | `session/sessionManager.ts`、`session/agentsPoller.ts`、`session/daemonLog.ts` | 高 |
| 会话间通信 | 内置 SendMessage（`crossSessionInbound: accept`），是提示词规定的唯一沟通方式 | `resources/prompts/common.md`、`session/modelProvider.ts` | 高 |
| app 往会话注入消息 | 往 PTY 写 bracketed paste，只在 idle 时写；ESC 打断 | `project/triageBridge.ts`、`project/taskReview.ts` | 中 |
| 按会话配置 | `--model`、`--append-system-prompt-file`、`--mcp-config`、`--settings <JSON>`（env、deny 列表、插件开关）、`--permission-mode bypassPermissions` | `session/modelProvider.ts` | 中 |
| MCP | app 内置 Streamable HTTP + Bearer，每个会话一份配置 | `mcp/mcpServer.ts` | 低 |
| 恢复 | `--resume <sessionId>`：重启、唤醒、离线拉起、提示词过期重启 | `sessionManager.ts`、`offlineRecover.ts`、`staleRestart.ts` | 中 |
| transcript | 读 `~/.claude/projects/…/<sid>.jsonl`：context 占用、实际模型 id、成本、限额错误 | `session/contextUsage.ts`、`cost/transcriptReader.ts` | 中 |
| 额度 / 登录 / 信任 | OAuth 用量接口、`/login` 文案识别、`~/.claude.json` 信任标记 | `quotaOAuthProvider.ts`、`loginFlow.ts`、`session/trust.ts` | 中 |
| 建项目助手 | `-p` + stream-json 双向管道 | `project/setupAssistant.ts` | 中 |

## 3. ZCode 能做什么

| 能力 | Claude Code | ZCode |
|---|---|---|
| 预编译 CLI | 有 | **没有**：Release 只有桌面安装包；CLI 要从源码构建（Node 24 + pnpm），npm 上也不发布 |
| 模型 | Anthropic（其他要经 Provider 代理） | 原生支持 OpenAI / Anthropic / Google 多种协议 |
| `--model` / 追加系统提示 / `--mcp-config` / `--settings` | 有 | **都没有**：文档明确不要用 `--model`；配置只能放进 `~/.zcode` 或项目的 `zcode.json` |
| 后台守护、`agents` 列表、attach | 有 | **没有**对应物 |
| 跨会话消息 | SendMessage 跨进程可用 | SendMessage 只能发给本会话起的子代理；会话控制工具只管**本进程内**的会话，文档写明不做跨终端路由 |
| headless | `-p` + stream-json | `-p` + `--output-format stream-json`（NDJSON） |
| 程序化协议 | SDK | `zcode app-server --stdio`（ZCode Protocol：session create / resume / send / subscribe / setModel / setMode）；WebSocket 还在计划中，文档主要面向它自家的桌面端 |
| resume | `--resume` | `--resume <id>` / `-c`；会话存在 SQLite，表结构不是稳定 API |
| 项目说明 | CLAUDE.md | AGENTS.md（不读 CLAUDE.md） |
| skills / hooks / 插件 | 有 | 有（`.zcode/skills`、7 种 hook、插件市场，号称兼容 Claude Code 插件格式） |
| 全自动 | bypassPermissions | `yolo`；没有系统沙箱 |
| 用量 | token + 按价格表算成本 | 只有 token（JSON 输出、SQLite `model_usage`），不算钱；智谱 Coding Plan 有额度查询接口 |
| 成熟度 | — | 源码按快照同步，**Issues 已关闭**，CLI 包版本 0.1.0；参数会随构建版本变化；默认向官方服务发遥测请求 |

## 4. 要换的话需要做什么

```mermaid
flowchart LR
  A[Flagship] --> R{AgentRuntime 抽象层}
  R --> C[ClaudeCodeRuntime<br/>现有实现]
  R --> Z[ZCodeRuntime<br/>新写]
  Z --> S[每会话一个 app-server --stdio 进程<br/>独立 ZCODE_DATA_BASE_DIR]
  Z --> B[Flagship 自建消息总线<br/>代替 SendMessage]
  Z --> W[Flagship 自建守护 / 状态机<br/>代替 --bg + agents]
```

1. **抽出 AgentRuntime 接口**：启动、停止、resume、注入、状态、transcript / 用量、登录。现在这些散在 `claudeCli` / `sessionManager` / `modelProvider` 等多处，抽象本身就是 1 级的大改动。
2. **ZCodeRuntime**：每个会话一个 `app-server --stdio` 子进程，配一个独立的数据目录，承担 provider、MCP、AGENTS.md 的按会话配置。app 自己负责守护、休眠、崩溃重启。
3. **会话间消息总线**：在 Flagship MCP 里加一个 `send_message` 工具，由 app 转投（目标空闲时直接注入，忙时排队）。提示词要按执行环境分两套。
4. **周边适配**：状态、用量（只有 token）、额度、登录、信任、skills 扫描、建项目助手。
5. **分发**：用户要自己从源码构建 ZCode CLI，或者由 Flagship 固定某个版本代为构建；它的参数和协议会随快照变化，需要锁版本并写兼容层。

粗估：抽象层加 ZCode 实现，大约 5~8 个 1~2 级任务。之后还要长期跟随 ZCode 的快照变化。

## 5. 可选方向

- **A. 不换**：如果只是想用 GLM，继续走 Model Provider（Claude Code + GLM 端点）。工作量为零。
- **B. 先做最小试点**：只让**一个 worker** 跑 ZCode（app-server stdio），会话间消息先走 Flagship MCP 转投，验证派单、提交、合并整条链路，再决定要不要推广。约 3~4 个任务。
- **C. 全面替换 / 双执行环境并存**：做 AgentRuntime 抽象，所有角色都能选执行环境。工作量最大，ZCode 的成熟度风险也最高。

建议 **A**。如果你换执行环境另有动机（比如摆脱对单一厂商的依赖、成本、ZCode 某项特有能力），告诉我，再考虑 B。

## 来源

- ZCode：[README.en.md](https://github.com/zai-org/ZCode/blob/main/README.en.md)、[CLI 用法文档 `apps/zcode-cli/docs/usage/`](https://github.com/zai-org/ZCode/tree/main/apps/zcode-cli)（02 CLI 参数、03 配置、05 权限、06 会话、07 MCP、11 memory、13 自动化）、[subagent 设计 `docs/design/v2/tool/07-subagent.md`](https://github.com/zai-org/ZCode/tree/main/apps/zcode-cli/docs/design/v2)、`packages/bootstrap/src/cli-session-control/CONTRACT.md`、`NOTICE.md`、[Release v4.0.0](https://github.com/zai-org/ZCode/releases/tag/v4.0.0)
- 叫「zcode」的其他项目：[WidgetA/zcode-cli](https://github.com/WidgetA/zcode-cli)（Codex 的分支，默认接 GLM）、[Softorize/zcode](https://github.com/Softorize/zcode)（用 Zig 写的 CLI），都不在本次调研范围内。

## 结论

2026-12-21 用户答复：
1. 调研对象确认是 Z.ai 官方的 ZCode（zai-org/ZCode）。
2. 动机：想用 GLM 等非 Anthropic 模型。
3. **方向 A，不换执行环境**。需要 GLM 时继续走 Model Provider，即 Claude Code 加 GLM 端点（P-1 / D-26 已支持）。不建 AgentRuntime 抽象层，也不做 ZCode 试点。

以后如果 ZCode 补上了跨进程会话控制、按会话传入配置（model / 系统提示 / MCP）和官方 CLI 分发，或者动机变了（例如要摆脱对单一厂商的依赖），再按第 4、5 节重新评估。
