# I6 冒烟测试：真实 `--bg` 启动参数组合

日期：2026-11-13 · Claude Code 2.1.323 · Electron 45.3.1（`ELECTRON_RUN_AS_NODE`）· 代码基线 `feat/mvp0` c4d514e

## 结论

| # | 验证项 | 结果 |
|---|---|---|
| 1 | `claude --bg` 接受完整参数组合，会话进入 `agents --json` 且有 pid | PASS |
| 2 | 60s 内收到 `session_hello`，键集合一致，clear 键全为 empty/unset → envOk | PASS（30.2s） |
| 3 | 会话内 PATH 含 volta / homebrew（C2 登录 shell 注入） | PASS |
| 4 | triage 角色提示词生效：转发请求 → `route_note`（routed 事件），无实质工作 | PASS（有 2 个提示词问题，见下） |
| 5 | 按 id stop 后消失；`buildStartArgs` + `resumeSessionId` 恢复，transcript 延续，再次 hello | PASS（bgId 与 sessionId 都会变） |
| 6 | MCP 停 5s 后同端口重启，会话再调 `task_list` | 观察项：成功 |

`buildStartArgs` 的完整参数组合（`--bg -n --model --permission-mode bypassPermissions --mcp-config --append-system-prompt-file --settings [--resume] <prompt>`）在 `--bg` 下可用，Task 16 可以按现状组装。

## 方法

- 一次性脚本（scratchpad，不入库）用 rolldown 打包 `src/main` 的真实模块（`?raw` 用小插件内联），在 Electron 自带 node 下运行。
- 真实模块：`startMcpServer`（端口 47899）、`EventLog`、`BoardStore`、`writeMcpConfig`、`renderPrompt` / `writePromptFiles`（triage）、`initialPromptFor`、`resolveLoginEnv` + `mergeLoginEnv` + `buildSessionEnv`、`cleanEnv`、`buildStartArgs`、`resolveClaudeBinary`、`createClaudeCli`。
- 替身：`SessionManager` 只实现 `recordHello`（与真实实现相同的 clear/set 判定）；`resolve` 只认 `flagship-smoke` / `flagship-smoke-triage` + 随机 32 字节 token。
- 为了模拟 Finder 启动，脚本进程以 `env -i HOME USER PATH=/usr/bin:/bin:/usr/sbin:/sbin SHELL=/bin/zsh` 运行（无 LANG），PATH/LANG 只能来自 `resolveLoginEnv`。
- cwd：`git worktree add -b smoke/triage <scratch>/smoke-wt main`（从 `/Users/kejinghan/projects/flagship`），继承主仓库信任，未改 `~/.claude.json`。
- PTY：node-pty 直接 `claude attach <bgId>`（cwd = 会话 cwd，`cleanEnv(baseEnv)` + `TERM=xterm-256color`），等到 `\x1b[?2004h` 后按 INPUT 序列 `\x1b[200~…\x1b[201~\r` 写入；`@xterm/headless` 回放得到屏幕文本。

## 证据

### 1. 完整参数被 `--bg` 接受 — PASS

```
登录 shell：baseEnv PATH 含 volta: true 含 homebrew: true LANG: en_US.UTF-8
sessionEnv 键：["PATH","LANG"]          # 无代理变量；无凭据代理警告
claude binary：/Users/kejinghan/.local/bin/claude
启动参数（settings 已脱敏）：["--bg","-n","flagship-smoke-triage","--model","haiku","--permission-mode","bypassPermissions",
  "--mcp-config",".../project/mcp/flagship-smoke-triage.json","--append-system-prompt-file",".../project/prompts/triage.md",
  "--settings","<settings: env keys=23, crossSessionInbound=accept>","请先调用 session_hello 完成启动自检，然后待命。"]
[1] cli.start 返回 bgId=714d5ebd，耗时 4015ms
[1] agents --json：{"pid":71147,"id":"714d5ebd","kind":"background","sessionId":"714d5ebd-1377-…","name":"flagship-smoke-triage","status":"busy","state":"working"}
```

settings env 共 23 键 = sessionEnv 2 键（PATH、LANG）+ claude-official 的 21 个 clear 键。

### 2. `session_hello` 与 envOk — PASS

```
[2] hello 于启动后 30176ms 到达；键集合一致=true；全部 clear 为 empty/unset=true；状态计数 {"empty":20,"unset":1} model claude-haiku-5-5
```

- 作者 `flagship-smoke-triage`（经 `resolve` 鉴权的会话名），missing=[]，extra=[]。
- `CLAUDE_CODE_OAUTH_TOKEN` 报 `unset`，其余 20 个 clear 键报 `empty`：说明 `--settings` 的 `""` 注入成功，而 claude 自己不把 OAUTH_TOKEN 的空值传给子进程（或在启动时删除）。recordHello 两种都接受，envOk=true。
- 30s 偏慢：首回合包含用户级 SessionStart hook（SonarQube）、一次 Bash 自检和 `ToolSearch` 加载 `session_hello` 的 schema。60s 门限够用，但不宽裕。

### 3. 会话 PATH 含 volta / homebrew — PASS

通过 PTY 的 bash 模式直接在会话里执行 `!printenv PATH | tr ':' '\n' | head -n 30`（不经模型转述），屏幕输出含：

```
/opt/homebrew/opt/postgresql@15/bin
/opt/homebrew/bin
/opt/homebrew/sbin
/Users/kejinghan/.volta/bin
```

- 只输出了 PATH，没有回显任何密钥。
- 局限：claude 守护进程本来就在运行（用户自己的会话拉起的），无法在本次测试中区分 PATH 来自 `--settings` 注入还是守护进程继承。但发起 `claude` 的进程 PATH 只有 4 项系统目录，且 Task 2 探针已证实 `--settings` env 对会话生效，所以链路成立。

### 4. 角色提示词：转发 → `route_note` — PASS（附问题）

注入 `请把这句话转给 architect：测试`，4s 内：

```
EVENT routed      → flagship-smoke-architect: 用户发送"测试"，按用户指定转给 architect
EVENT post_to_user 转发失败：`flagship-smoke-architect` 当前不可达（SendMessage 返回 "No agent named 'flagship-smoke-architect' is reachable"）…
```

transcript 中的工具调用：`SendMessage(to=flagship-smoke-architect, "用户消息：测试")` ×2、`route_note` ×2（与 SendMessage 同批发出）、`post_to_user`。没有读写文件、建任务或回答问题。architect 会话本次故意不存在，SendMessage 失败是预期的。

发现的问题（不影响 PASS，建议修提示词）：

- **P1 `route_note` 与 SendMessage 并行发出**：模型在同一批工具调用里发了 SendMessage 和 route_note，所以 SendMessage 失败时 routed 事件已经写入，时间线上出现一条"已转发"但实际未送达的记录（模型自己在回复里也承认了）。建议 triage.md 第 3 步改为"SendMessage 返回成功后再调用 route_note；失败时不调用 route_note，用 post_to_user 报告失败"。

### 5. stop 与 `--resume` 恢复 — PASS

```
[5] 停止前条目：{"pid":71147,"id":"714d5ebd","sessionId":"714d5ebd-1377-4207-866e-8d01d510919c","status":"idle"}
[5] stop 后从存活列表消失：true
[5] resume 启动返回 bgId=c22f9b73（原 714d5ebd），耗时 4677ms
[5] resume 后条目：{"pid":23144,"id":"c22f9b73","sessionId":"c22f9b73-7c5e-4d33-b55d-9de835690744","name":"flagship-smoke-triage","status":"busy"}
[5] resume 后 hello：15560ms
[5] transcript：新 sessionId 的 jsonl 含停止前的消息（newHasOld=true）；旧 jsonl 不含"会话已恢复"
```

- `--bg --resume <sessionId>` 产生**新的 bgId 和新的 sessionId**（新 sessionId 以新 bgId 开头），对话历史复制进新 transcript（fork 式延续）。attach 新会话，屏幕上能看到停止前那一回合的 PATH 输出。
- 旧条目在 `agents --json --all` 里以 `state:"stopped"` 留存，新条目停止后是 `state:"done"`。
- `SessionManager` 已按轮询结果刷新 bgId/sessionId（sessionManager.ts 中 `updateRecord(... bgId: entry.id, sessionId: entry.sessionId)`），与这一行为相符。`claudeCli.start` 返回的 bgId 就是新的 `c22f9b73`。
- `--settings` env 在 resume 后仍然生效（第二次 hello 同样 20 empty + 1 unset）。
- 注：brief 中的 `resumePromptFor('triage')` 在代码里是 `initialPromptFor('triage', { resumed: true })`（返回 `RESUME_PROMPT`），本次用的就是它。

发现的问题：

- **P2 恢复提示词 + 全局会话名空间**：`RESUME_PROMPT` 要求"继续未完成的工作"，triage 把上一回合失败的转发当成未完成工作，调用了 `ListAgents`，看到了用户的**所有** peer 会话（14 个，含正式 Flagship 的 `flagship-architect`、`flagship-worker-1` 和其他项目），然后 `post_to_user` 问用户"是否把'测试'转给 `flagship-architect`"。这次它没有擅自发送，但说明 SendMessage/ListAgents 的名字空间是全机共享的：dev 版或别的项目的会话可能被错发到正式版同名角色。建议：
  - common.md 明确"只给团队名单中的完整会话名发 SendMessage；名单里的会话不可达时，不要用 ListAgents 寻找替代对象，用 post_to_user 报告"；
  - triage 的恢复提示词不要求"继续未完成的转发"（转发失败已报告给用户，由用户重发）。

### 6. MCP 中断恢复 — 观察：成功

```
[6] MCP 已关闭，等待 5s
[6] MCP 已在同端口重启
[6] 已注入 task_list 请求
MCP task_list 被调用                     # 注入后 1.2s
EVENT post_to_user `task_list`（不带参数）返回：**（无任务）**
[6] task_list 调用到达服务端：true  期间成功鉴权请求数：2
```

- MCP 服务端是无状态 HTTP（每请求新建 server/transport），会话侧 HTTP MCP 客户端在服务端重启后无需重连即可继续调用。会话空闲期间的短暂中断对会话透明。
- 未覆盖：中断期间会话正好调用工具的情况（预期该次调用失败，模型自行处理）。

## 清理

- 会话：`714d5ebd` 已在第 5 步 `claude stop`；`c22f9b73` 在结束时 `claude stop`。`agents --json` 中已无 `flagship-smoke-*` 条目（`--all` 中保留已停止记录，按约束不 `claude rm`）。
- 临时 worktree 已 `git worktree remove`，`smoke/triage` 分支已 `git branch -D`，`git worktree prune` 完成。
- MCP 端口 47899 已关闭。
- 没有碰其它 claude 会话、`~/.claude.json`、Flagship.app 或其数据目录。
- 原始日志、屏幕快照、results.json 在 scratchpad 的 `smoke/` 下，一次性产物，不入库。
