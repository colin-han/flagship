# @flagship/dsh-plugin

Flagship 讨论组件的 [DeepSeek Harness（DSH）](https://www.npmjs.com/package/@deepseek-ai/dsh) 原生插件（D-108 M1）。规则来自 [`@flagship/board-core`](../board-core)，与 Flagship app 的讨论语义一致。

- **模型工具**：`discussion_create / get / list / reply / update_topic / subscribe`。
- **提示词段** `flagship:policy`：需要用户决定的事，先找相关讨论。
- **接管 `ask_user_question`**：提问变成讨论里的一条提问评论，用户在讨论 tab 里作答，答案送回会话。
- **右侧栏 tab「讨论」**：列表、详情、填写提问表单、回复、定论 / 关闭。

已验证版本：`@deepseek-ai/dsh@0.3.0-rc.1`（Web profile，node 24）。DSH 还在 rc 阶段，换版本前先按 [dsh-spike.md](../../docs/requirements/dsh-spike.md) 重新验证。

## 安装

1. 构建：在仓库根目录执行

   ```bash
   volta run yarn install
   cd packages/dsh-plugin && volta run yarn build   # 产出 lib/index.js（host）与 lib/client.js（浏览器端）
   ```

   `board-core` 会打进产物里。DSH 的运行时包（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-storage-domain`、`@deepseek-ai/dsh-llm`）和 `zod` 不打包，运行时从 DSH 的安装目录解析。

2. 放到 DSH 安装目录**里面**，保证 Node 能沿目录向上找到 DSH 的 `node_modules`。例如 DSH 装在 `<dsh-prefix>`（`<dsh-prefix>/node_modules/@deepseek-ai/dsh`）：

   ```bash
   mkdir -p <dsh-prefix>/plugin/flagship-dsh-plugin
   cp -R package.json lib <dsh-prefix>/plugin/flagship-dsh-plugin/
   ```

3. 用 `--patch` 加载插件。`name` 写入口文件的**绝对路径**；写包目录会报 `ERR_UNSUPPORTED_DIR_IMPORT`：

   ```yaml
   # <your>.patch.yml
   - insert:
       - id: flagship-dsh-plugin
         name: '<dsh-prefix>/plugin/flagship-dsh-plugin/lib/index.js'
   ```

   ```bash
   dsh --profile web --patch <your>.patch.yml
   ```

   浏览器端的 tab 由 `package.json` 里的 `dsh.client` 声明和 `./client` 导出加载，不需要额外配置。

4. **打开 timed 提问（建议）**：Web profile 默认装的是阻塞版 `ask_user_question`。它没有超时，也就没有「迟到回复」。要用 timed 模式，就得给 agent preset（如 `preset-standard`）里的 `tool-ask-user` 配 `mode: timed`。这个配置嵌在 preset 的 `config.plugins` 里，patch 只能把整块 preset 配置换掉。做法见 [dsh-spike.md](../../docs/requirements/dsh-spike.md) 的 patch 一节：先导出默认配置，复制 preset 那一块，再加上 `mode: timed`。不打开也能用：用户在等待期间作答照常送回；会话因为别的原因中止后再答，就只记进讨论。

## 怎么用

### 讨论区

每个 workspace（DSH 的工作区，相当于 Flagship 的项目）有一份独立的讨论区。会话通过它所属的 workspace（`workspaceRegistry` 的 `record.sessionIds`）找到讨论区；不属于任何 workspace 的会话不能用讨论工具。

数据存在 DSH 存储域 `flagship_board` 里（`DSH_HOME` 下），各表的 key 都是 `<workspaceId>/<id>`：

| 表 | 用途 |
|---|---|
| `discussions` | 讨论（含主题历史） |
| `events` | 事件日志 |
| `questions` | 被接管的提问 |
| `focus` | 会话最近操作过的讨论 |
| `tasks` / `phases` | M2 再用 |

### 提问怎么落进讨论

会话调 `ask_user_question` 时，插件前置注册的 answerer 先认领请求，DSH 原生的提问卡片就不在等待期间弹出了。插件按下面的顺序选一个讨论，把题目写成一条提问评论：

1. 题目里写了 `D-n`，并且这个讨论还没定论 / 关闭：用它；
2. 否则用这个会话最近用讨论工具操作过、还没定论 / 关闭的讨论；
3. 都没有：新建一个「确认」类讨论（quick）。

用户在讨论 tab 里提交答复：

- 等待窗口内：直接作为工具结果返回；
- 窗口已过（timed 超时，工具已返回 pending）：用 `userQuestions.answer` 作为迟到回复送回，会话开一个新回合；
- 用户在 DSH 原生卡片里回答了迟到的提问：讨论里同步记一条用户回复，注明「在 DSH 的提问卡片里作答」。

用户在讨论里回复、作答、定论、关闭时，插件会给**订阅者**会话（创建者、`discussion_subscribe` 过的）发一条 `[Flagship 讨论] …` 消息（`followup`）。已经直接收到答案的提问会话不会再收到这条通知。

### tab ↔ host 通道

讨论 tab 调插件自己注册的 HTTP 路由 `/flagship-board/api/*`（`ctx.webServer.register`）：

- **鉴权**：用默认的 `required`，与 DSH 页面是同一套鉴权，浏览器自动带上，不另发 token。
- **写操作**：只收 POST + JSON；DSH 自己做来源检查，插件再校验 `Origin` 与 `Host` 同源。
- **作用域**：每个请求都带 `workspaceId`，写操作还要带 `sessionId`，并核对这个会话属于该 workspace。
- **推送**：讨论有变化时，SSE（`/flagship-board/api/events`）把存储域的 `domain/changed` 推给 tab，tab 收到就刷新。

| 方法 | 路径 | 参数 |
|---|---|---|
| GET | `api/context` | `sessionId` → 所属 workspace |
| GET | `api/discussions` | `workspaceId` |
| GET | `api/discussion` | `workspaceId`、`id` |
| GET | `api/events` | `workspaceId`（SSE） |
| POST | `api/answer` | `workspaceId`、`sessionId`、`id`、`formKey`、`answers`、`note?` |
| POST | `api/reply` | `workspaceId`、`sessionId`、`id`、`body` |
| POST | `api/settle` | `workspaceId`、`sessionId`、`id`、`conclusion?`（主题还没有 `## 结论` 段时必填） |
| POST | `api/close` | `workspaceId`、`sessionId`、`id`、`reason` |

## 限制

- **DSH Desktop 未实测**：只验证了 Web profile。Desktop 是外面套一层 Electron，浏览器端插件走同一套 client-modules。按 DSH webserver 的文档，Electron 从 `file://` 加载界面，fetch 经 IPC 桥带上凭据转发给 Host，所以这条路由按理也能用。但 tab 用的是相对路径 fetch 和 `EventSource`，经桥转发后是否可用没有实测。
- **只支持 md 主题**：不支持 html 主题、附图、绑定仓库文件（因此没有「文档」类，只有「确认」与「讨论」）。这些是 Flagship 专属的参数。
- tab 把主题和留言**按纯文本显示**，不渲染 markdown。
- **还没有任务和阶段的工具**（M2 / M3）；提问续在哪个讨论按上面的规则选，不看任务关联。
- 写入用进程内的锁串行。同一份 `DSH_HOME` 只能由一个 DSH 进程写；跨进程推送不在本期（`domain/changed` 只在进程内）。
- **阻塞版 `ask_user_question`**（没打开 timed）：请求被中止后，再作答只记进讨论，不送回会话。

## 开发

- 规则与传输无关的逻辑都在 `src/` 下，可以直接单测：存储适配 `storage.ts`、讨论操作 `board.ts`、工具 `tools.ts` / `params.ts`、提问接管 `questions.ts`、HTTP 路由逻辑 `api.ts`。单测在 `tests/`，随仓库的 `volta run yarn test` 一起跑。
- `src/host/index.ts` 只做 DSH 接线；用到的 DSH 包的最小类型声明在 `src/host/dsh-shims.d.ts`。
- 端到端验证：按 [dsh-spike.md](../../docs/requirements/dsh-spike.md) 在隔离目录安装 DSH，用脚本化假模型（`LlmAdapter`）驱动会话，不需要 API key。
