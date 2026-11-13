# 会话托管探针结论（Task 2）

日期：2026-11-13 · Claude Code 2.1.323 · macOS（Darwin 25.6）· node-pty 1.1.0 · @xterm/headless 6.0.0

## 结论

```
HOSTING=bg
TRUST=inherit-from-repo   # worktree 继承主仓库信任；只要求 project.repoPath 已信任；只读检查，不写 ~/.claude.json
INPUT=\x1b[200~<payload>\x1b[201~\r   # payload：换行统一为 \n、删掉 ESC(\x1b)，且去掉开头空白后不能以 "/" 或 "!" 开头（需要时加前缀，如 "用户消息："）
ALIVE=entry ∈ `claude agents --json` && entry.kind === "background" && typeof entry.pid === "number"
```

各值的完整含义：

- **HOSTING=bg**：Step 1（node-pty 中的 attach 渲染与输入）和 Step 2（detach 不杀会话、能再次挂载）都通过。同时挂载多个 attach 也没问题（两个都能看、都能输入，互不踢掉）。不需要回退到 tmux。
- **TRUST=inherit-from-repo**：用 `git worktree add` 创建的目录，不管放在哪里，都继承**主仓库**的信任记录（`~/.claude.json` 里的 `projects[<主仓库 realpath>].hasTrustDialogAccepted`）。所以 app 只要求 `project.repoPath` 本身已被信任（用户在仓库里跑过 `claude` 并接受过信任提示）。
  - `ensureTrusted(dir)` 的建议实现：
    1. 用 `git -C <dir> rev-parse --path-format=absolute --git-common-dir` 取 common dir，它的父目录就是主仓库根，再取 realpath。
    2. **只读**地读 `~/.claude.json`，检查 `projects[<主仓库根>].hasTrustDialogAccepted === true`。
    3. 不满足就抛错：「请在 <repo> 运行一次 `claude` 并接受信任提示」。界面要显式报错。
    4. `claude --bg` 的 stderr 是最终判据：出现 `Workspace not trusted.` 就同样报这个错。
  - **不写** `~/.claude.json`，原因见下面 Step 5。
- **INPUT**：一次 `pty.write(...)` 里依次写 bracketed paste 起始 `\x1b[200~`、文本、结束 `\x1b[201~`，再紧跟 `\r` 提交，不需要延迟。多行、长文本（40 行）、中文、`@xxx` 都已验证。
  - 文本里的 `\r\n` / `\r` 要换成 `\n`，并删掉 `\x1b`，防止文本里自带 `\x1b[201~` 提前结束粘贴。
  - 文本开头不能是 `/` 或 `!`，判断时先忽略开头空白。即使在 bracketed paste 里，开头的 `!` 也会进入 bash 模式并执行命令；` /clear` 前面带空格也照样执行了 `/clear`。
  - 不在 bracketed paste 里的普通 `\n`（Ctrl+J）同样会插入换行而不提交。但普通输入在文本里含 `\r` 时会提前提交，所以统一用 paste。
- **ALIVE**：存活看 `pid`，不能看 `state`。其余情况：
  - 条目在 `--json` 里但没有 `pid`：刚启动、还没就绪（实测持续约 1–2s），映射为 `starting`。超时（建议 30s）还没有 pid，映射为 `failed`。
  - `--json` 里没有该条目：映射为 `offline`。`--all` 里会以无 `pid`、无 `status` 的形式出现，`state` 可能是 `stopped`，也可能**仍是 `done`**。
  - 存活条目的 `status` 观测到三种值：`busy | idle | waiting`。其中 `waiting` 对应 `state: "blocked"`，表示在等用户回答对话框（如 AskUserQuestion）。

## 运行方式

- 依赖：`volta run yarn add node-pty @xterm/headless`。
  - yarn 提示 "build scripts have been disabled"，但 postinstall 里的 `electron-builder install-app-deps` 已按 Electron ABI 构建出 `node_modules/node-pty/build/Release/pty.node` 和 `spawn-helper`（`spawn-helper` 有可执行权限）。
  - 注意：`prebuilds/darwin-arm64/spawn-helper` **没有** +x。如果哪天加载落到 prebuilds 上，会出现 `posix_spawnp failed`，需要 `chmod +x`。
  - 已处理（Task 11）：postinstall 末尾运行 `scripts/fix-node-pty.mjs`，为 `build/Release` 与 `prebuilds/<platform>-<arch>` 下的 `spawn-helper` 补 +x，并在缺少 Electron ABI 的 `build/Release/pty.node` 时告警。node-pty 由 electron-vite `build.externalizeDeps` 外部化，只在主进程 `require`。
- 编译：
  `node_modules/.bin/tsc --module commonjs --moduleResolution node --target es2022 --esModuleInterop --skipLibCheck --types node --outDir <scratch>/build scripts/spikes/attach-spike.ts`
- 运行：用 Electron 自带的 node（node-pty 是按 Electron 重建的）。
  `ELECTRON_RUN_AS_NODE=1 NODE_PATH=$PWD/node_modules SPIKE_CLAUDE_BIN=$HOME/.local/bin/claude SPIKE_OUT_DIR=<scratch> SPIKE_ATTACH_CWD=<会话cwd> node_modules/.bin/electron <scratch>/build/attach-spike.js <cmd> …`
  - 子命令：`start / agents / watch / attach <id> <tag> <scenario.json> / multi / replay / stop`，说明见脚本头注释。
  - 场景 JSON 的步骤类型：`wait / write / waitFor / snapshot / agents / resize / kill`。
- 所有 `claude` 子进程（`--bg`、`agents`、`stop`、`attach`）都只带最小环境：`HOME USER PATH TERM=xterm-256color LANG=en_US.UTF-8 SHELL`。
- 每个会话都带这些参数：`--model haiku --permission-mode bypassPermissions --settings '{"env":{},"crossSessionInbound":"accept"}'`。
- 原始输出（`*.raw`）、`@xterm/headless` 回放得到的屏幕文本（`*.screen.txt`）、日志都在 scratchpad 的 `spike-t2/`，属于一次性产物，不入库。
- `scripts/` 已加入 `tsconfig.node.json` 的 include，所以脚本会被 `yarn typecheck` 和 `yarn lint` 检查。

## 证据

### Step 1：attach 渲染与输入 ✅

- 启动：`claude --bg -n flagship-spike-a --model haiku … "Reply with exactly the word READY…"`，cwd 为 mvp0 worktree。
  ```
  start exit=0 in 5235ms
  stdout: backgrounded · 8ed47b5b · flagship-spike-a
  stderr: Starting background service…
  ```
  - 守护进程没在运行时，第一次调用会把它拉起来，耗时约 5.2s。之后每次 `--bg` 约 3.7–4.5s。
- attach：node-pty `cols 120 rows 40` 运行 `claude attach 8ed47b5b`。
  - 首屏在 0.5s 内出现（第一次 attach 约 4.5s）。
  - 输出按 120 列重排。用 `@xterm/headless` 回放后屏幕正常：banner、历史对话、`⏺ READY`、输入框、状态栏、`⏵⏵ bypass permissions on`。
- 输入：写入 `"回复 PONG\r"`，6s 内屏幕出现 `❯ 回复 PONG` / `⏺ PONG`（见 `s1.raw.s1-after-pong.screen.txt`）。
- 多行：
  - 普通写入 `第一行…\n第二行：请只回复 MULTIA\r`：两行进了同一条消息，回复 `⏺ MULTIA`。
  - bracketed paste 写入 `\x1b[200~第一行…\n第二行：请只回复 MULTIB\x1b[201~\r`：同样一条消息，回复 `⏺ MULTIB`。
- 边界情况：
  - 40 行长文本 paste 后 `\r`：成功提交，回复 `LONGP`。
  - 带 `@package` 的文本：会弹出文件补全，但 1.5s 后的 `\r` 仍按原文提交，回复 `ATPLAIN` / `ATPASTE`。
  - 会话 busy 时 paste+`\r`：消息进入队列，当前回合结束后执行，回复 `QUEUED`。
- **特殊前缀（必须防护）**：
  - `\x1b[200~!echo BANGPASTE\x1b[201~\r`：进入 bash 模式，真的执行了 `! echo BANGPASTE ⎿ BANGPASTE`。
  - `\x1b[200~ !echo …\x1b[201~\r`（前面加空格）：当作普通消息，回复 `SPACEOK`。
  - `\x1b[200~ /clear 这是一条普通消息…\x1b[201~\r`：**执行了 `/clear`**，上下文清零（`Ctx: 0`，`SessionStart:clear`）。
  - `\x1b[200~用户消息：/clear 不是命令…\x1b[201~\r`：当作普通消息，回复 `MULTIATTACH`。
  - 结论：前面加空格只能防 `!`，防不了 `/`；必须加一个非空白前缀。
- **对话框打开时注入**：会话在 AskUserQuestion 对话框中时 paste+`\r`，文本会成为对话框的自由回答（`→ 用户消息：请只回复 INDIALOG`），不会作为新消息排队。
  - 这时 `agents --json` 是 `status:"waiting", state:"blocked"`，app 注入前可以先检查。

### Step 2：detach 不杀会话 ✅

- 每个场景结束时，以 SIGHUP kill attach（相当于关窗口），共 10 余次。会话 pid 一直是 3219，没变过。
- 会话 busy 时 SIGKILL attach（`请数到 15` 刚提交 1s）：
  ```
  agents[right-after-SIGKILL-while-busy] --json: {"pid":3219,"status":"busy","state":"working"}
  agents[5s-after-SIGKILL]               --json: {"pid":3219,"status":"idle","state":"done"}
  ```
  - 再次 attach 看到 1–15 完整输出（回合在无人挂载时跑完了），继续 paste 输入，回复 `AFTERREATTACH`。
- detach 的方式：
  1. **app 侧**：kill attach 进程，可靠。SIGHUP 通常立即退出；attach 停在 agent view 时 1s 内可能没退，建议补一个 SIGKILL 兜底。
  2. **TUI 内**：输入框为空时按 `←`，或快速连按两次 Ctrl+C（间隔 300ms），会**切到 agent view**，进程不退出。第一次 Ctrl+C 会提示 `Press Ctrl-C again to detach (session keeps running)`。两次间隔 1.5s 时不会 detach。
  3. agent view 里按 Enter 回到会话。
  4. Ctrl+Z（帮助里说会回到 shell）没有测：node-pty 里没有作业控制 shell，挂起只会让 attach 进程卡住。

### Step 3：多次挂载 ✅（不互斥）

- `multi` 子命令：A 先挂载，4s 后 B 挂载同一会话。8s 后两者都在，屏幕一致；B 挂载时 A 收到约 1.7KB 的整屏重绘。
- 从 B 写入 `用户消息：/clear 不是命令，请只回复 MULTIATTACH`：
  ```
  A received 4426 bytes after B's write
  A exited? null  B exited? null
  ```
  - A、B 屏幕都出现 `⏺ MULTIATTACH`。
- 所以 attach 不互斥，也不会踢掉前一个。Task 11 仍按「每会话一个常驻 attach、多视图共享」实现，这样省进程，尺寸也只有一份。
- resize：`pty.resize(80,24)` 和 `pty.resize(160,45)` 都会立即按新尺寸整屏重绘，分隔线、状态栏宽度都跟着变。

### Step 4：存活判定

| 时刻 | `agents --json` | `agents --json --all` |
|---|---|---|
| `--bg` 返回后 0–1s | `{state:"working"}`（**无 pid、无 status**） | 同左，或已有 pid |
| +1–2s 运行中 | `{pid:18680,status:"busy",state:"working"}` | 同 |
| +6s 回合结束 | `{pid:18680,status:"idle",state:"done"}` | 同 |
| 等用户回答（AskUserQuestion） | `{pid,status:"waiting",state:"blocked"}` | 同 |
| 回复里向用户提问后 | `{pid,status:"idle",state:"blocked"}` | 同 |
| `claude stop` 后 | **不出现** | `{state:"stopped"}` 或 `{state:"done"}`，无 pid/status |
| 不受信任目录启动失败 | 不出现 | **也不出现** |

- `state` 像是一种语义摘要，不能用来判断存活或忙闲：
  - stop 后 `state` 仍可能是 `done`。
  - 复活后马上是 `status:"idle", state:"working"`。
  - 用户自己那个旧 bg 会话是 `state:"blocked"`，没有 pid。
- 忙闲只看 `status`。
- `claude agents --json` 一次约 0.24s，2s 轮询没有压力。
- 简单 prompt 从 `--bg` 返回到 idle 约 6s。`status` 变成 idle 时，屏幕上的 Stop hook 可能还在跑（用户级 hook）。
- `claude stop <id>` 约 0.7s，输出 `stopped <id>`。

### Step 5：信任

1. 新建 `$TMPDIR/flagship-trust-2xP3/`（realpath 为 `/private/var/folders/…/T/flagship-trust-2xP3`），在下面放三个目录做对照：

   | 目录 | 结果 |
   |---|---|
   | `wt`：mvp0 仓库的 `git worktree add --detach`（主仓库 `/Users/kejinghan/projects/flagship` 已信任） | ✅ `backgrounded · b59f9517` |
   | `repo`：全新 `git init` 的独立仓库 | ❌ `Workspace not trusted. Run \`claude\` in …/repo once and accept the trust prompt, then retry.` |
   | `plain`：普通目录 | ❌ 同上 |

   mvp0 worktree 本身也不在 `~/.claude.json` 的 projects 里，但能直接启动，靠的就是这条继承。
2. **(a) 继承**：备份 `~/.claude.json` 后，只给父目录 `projects["…/flagship-trust-2xP3"]` 加 `hasTrustDialogAccepted:true`。
   - `plain`（父目录下的非 git 子目录）：✅ 继承。
   - `repo`（父目录下的独立 git 仓库）：❌ 仍不受信任。向上查找到 git 仓库根就停。
   - 再给 `projects["…/repo"]` 加信任：`repo` ✅。
   - 它的 worktree 放到**完全不受信任的位置**（scratchpad 下）也 ✅。
   - 删掉 `…/repo` 这条记录后，同一个 worktree 立刻 ❌。这说明 worktree 的信任来自主仓库那条记录（因果已确认）。
   - 从二进制字符串也能看到对应逻辑：`projectPathForConfig` 取 git（主）仓库根；`SS()` 向上遍历父目录，git 内部遍历到仓库根为止。
3. **(b) 受支持的跳过方式**：没有。
   - `claude --help` 里没有相关参数；`--settings '{"hasTrustDialogAccepted":true}'` 无效（plain 仍报错）。
   - 二进制里有一个未文档化的 `CLAUDE_CODE_SANDBOXED` 环境变量能绕过信任，没有采用：它不受支持，而且如果由它拉起守护进程，这个变量会被之后所有 bg 会话（包括用户自己的）继承。所以没有实测。
4. **(c) 改 `~/.claude.json`**：可行。CLI 自己的报错信息也建议这么做（`…or set projects[<path>].hasTrustDialogAccepted: true in ~/.claude.json`）。但不推荐：
   - 这个文件一直在被其他运行中的 claude 进程改写，读-改-写有竞争。
   - 会话退出时会把自己目录的 project 条目写回（实测 `…/repo` 的条目被会话重新写成 `hasTrustDialogAccepted:false` 等全套字段）。
5. 选择：按 a→b→c 的优先级，取 (a) 的 worktree 形式，即 `TRUST=inherit-from-repo`。
   - Flagship 的 `worktree` 和 `integration` 目录都由 `git worktree add` 从项目仓库创建，自动继承。`repo` 类型的会话直接在仓库里跑，仓库本身需要已信任。
6. 清理：我加的两条记录已删除；会话退出时又写回的两条 temp 条目（`…/plain`、`…/repo`）也已删除。和备份比，projects 键集合完全一致。备份文件用完已删除。

### Step 6：判定与清理

- `HOSTING=bg`。
- 会话清理：
  - `flagship-spike-a / -b / -c / -t-wt / -t-plain / -t-repo / -t-repowt` 都已 `claude stop`，`agents --json` 里不再有 spike 会话。
  - `--all` 里还留着它们的已停止记录：按约束不用 `claude rm`。
- 目录清理：temp worktree 已 `git worktree remove` 并 `prune`，temp 目录已删除。
- 没有碰用户的其他会话，也没有停或重启守护进程。

## 后续任务必须知道的事

**Task 7（claudeCli / trust / env）**

- **`claude` 的路径**：当前 PATH 里第一个 `claude` 是 cmux 的 shim（`~/.cmuxterm/cmux-cli-shims/…/claude`，会 exec cmux 的 wrapper），真身是 `~/.local/bin/claude`（符号链接到 `~/.local/share/claude/versions/<ver>`）。探针用的是绝对路径。
  - 建议 app 解析 claude 路径时跳过 `*/cmux-cli-shims/*`，或在 settings 里允许配置 claude 路径。
  - 不要依赖 GUI app 的 PATH：Finder 启动的 app 的 PATH 不包含 `~/.local/bin`。
- `ensureTrusted`：按上面「结论」里的只读检查实现；`start()` 识别到 stderr 里的 `Workspace not trusted` 时，抛出带这段说明的错误。
- `--settings` 注入的 env 在 `claude stop` 再复活后**仍然生效**。实测：带 `FLAGSHIP_SPIKE_MARK=m1` 启动，stop 后用 attach 复活，`echo` 还是 `m1`。
- bg 会话会加载用户级 hooks、插件和 statusline（实测有 SonarQube 的 SessionStart hook、自定义状态栏）。这不影响托管，但界面上会看到这些输出。

**Task 8（SessionManager）**

- 状态映射：
  - 有 pid：按 `status` 映射 `busy | idle`；`waiting` 是新值，表示在等用户回答对话框。`SessionStatus` 没有这个值，建议映射为 `busy`，或新增 `waiting`。
  - 在 `--json` 里但没有 pid：`starting`（带超时）。
  - 不在 `--json` 里：`offline`。
- **`sessionId` 会变**：stop 后再 attach 复活，`id` 不变（8ed47b5b），`sessionId` 从 `8ed47b5b-f35f-…` 变成了 `6aa4dcdb-…`。持久化的 `sessionId` 要在每次轮询时从列表刷新；按名称和 `id`（bgId）关联更稳。
- 恢复已停止的会话：`claude attach <id>` 本身就会**复活**它（新 pid，保留对话和 env）。`claude stop --help` 也写着 "resume it later with `claude attach <id>`"。
  - `--bg --resume <sessionId>` 本探针**没有测**；按帮助文本是「同 ID 继续；已在运行则启动副本」。
  - Task 8 要么实测 resume，要么复活改用 attach。
- 失败的启动（不受信任目录）在 `--all` 里也不留记录，只能看 `--bg` 的退出码和 stderr。

**Task 10/11（INPUT / ptyHub）**

- **不要 attach 非存活会话**：attach 会把已停止的会话复活。ptyHub 的「3s 后重连」必须先按 ALIVE 规则确认会话仍存活；用户在界面上停止会话后，也不能被 ptyHub 意外拉起来。
- attach 进程的 `cwd` 设为**会话的 cwd**。agent view 和信任对话框用的是 attach 进程的 cwd：以 `$HOME` 为 cwd 时按 `←` 弹出了「Accessing workspace: /Users/kejinghan … trust this folder?」对话框。
- attach 必须在 TTY 里跑：不是 TTY 时只输出 `Attaching…` 就退出。node-pty 给出初始 `cols/rows` 即可，后续 `resize` 会正常传递。
- 输出特征（影响 xterm.js 配置）：
  - **备用屏幕** `\x1b[?1049h`：xterm.js 不积累 scrollback，历史滚动由 TUI 自己处理。
  - **鼠标跟踪** `?1000/1002/1003/1006h`：滚轮会发给 TUI；xterm.js 里选中文字要按住 Option 拖动，建议 `macOptionClickForcesSelection: true`。
  - 还会打开焦点事件 `?1004h`、bracketed paste `?2004h`、`?2031h`、kitty 键盘协议 push/pop（`\x1b[>…u` / `\x1b[<u`）、modifyOtherKeys `\x1b[>4m`，并发出 XTVERSION 查询 `\x1b[>0q`。
  - OSC 0 标题带转圈字符：`◐/◑ <name>` 表示忙，`✳ <name>` 表示空闲。
  - `TERM=xterm-256color` 且没有 `COLORTERM` 时，attach 输出 256 色（`38;5;n`）；daemon 日志里是 truecolor。如果想要真彩，可以给 attach 的 pty 加 `COLORTERM=truecolor`，它不敏感。
- 新视图回放：TUI 是整屏重绘的。直接回放 200KB 原始尾部，可能从某个序列中间开始。建议回放后对 pty 做一次 `resize` 微调（如 rows-1 再恢复），触发整屏重绘；或者在 main 侧维护一个 headless xterm 做序列化。新开一个 attach 也会触发整屏重绘。
- 用户可能在终端视图里误触以下按键：
  - 输入框为空时按 `←`，或快速连按两次 Ctrl+C：进入 agent view。它会列出用户**所有** bg 会话（包括与 flagship 无关的），还提供「新建会话」和「`ctrl+x` remove」。Enter 返回。
  - 输入框为空且有 prompt 建议（灰色占位文字，例如 `❯ 请只回复 BANGDONE`）时，单独按 `\r` 可能提交这条建议（未验证）。app 注入时永远不要单发 `\r`。
- TriageBridge 的 `userInput`「原样写入」需要按 INPUT 规则处理：文本开头去掉空白后是 `/` 或 `!` 时，必须加前缀（如 `用户消息：`）；否则用户输入 `/clear` 会直接清空 triage 的上下文。`[flagship-event] …` 前缀天然安全。
- 注入前检查 `status`：`waiting` 表示会话在等对话框回答，这时注入的文本会成为对话框的答案。
