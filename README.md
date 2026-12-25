# Flagship

[中文](README.md) | [English](README.en.md)

Flagship 是一个 macOS 桌面应用：把多个 [Claude Code](https://docs.claude.com/en/docs/claude-code) 会话组织成一支软件团队，为一个项目提供多 agent 协作的开发驾驶舱。

你只通过一个统一入口和项目交流。背后由分工明确的 agent 完成需求讨论、任务拆解、编码与合并；你在界面上看进度、回答问题、做决定，不用在一堆终端之间来回切换。

> 当前仅支持 macOS。界面与文档为中文。

## 它是怎么工作的

一个项目由若干角色组成，每个角色都是一个由 Flagship 拉起和管理的 Claude Code 后台会话：

| 角色 | 职责 |
|---|---|
| **triage** | 分诊用户输入和 app 事件，转给合适的会话；自己不做实质工作 |
| **architect** | 需求讨论、维护需求文档、架构决策、拆解任务 |
| **worker** | 在自己的 git worktree 中、在任务分支上实现任务；按档位分 H / M / L，按任务难度派单 |
| **reviewer** | 在集成目录把任务分支合并进主工作分支，合并前跑完整检查，不通过就打回 |
| **task-manager** | 处理看板上的简单管理指令（调优先级、改标题、取消等），可直接建指令明确的小任务 |

```mermaid
flowchart LR
  U[用户] -->|主入口| T[triage]
  T --> A[architect]
  A -->|task_create| B[(任务看板)]
  B -->|app 按规则派单| W[worker × N]
  W -->|merge_request| R[reviewer]
  R -->|合并| D[主工作分支]
  A <-->|讨论 / 提问| U
```

角色之间通过 Flagship 内置的 MCP 服务器协作，主要用到这些工具：

- **任务**：`todo → in_progress → review → merged`，支持依赖、挂起、暂停、执行时段、难度级别 1–5。任务由 app 按规则自动派给空闲且档位合适的 worker，不用人工指派。
- **讨论**：需要你拍板的问题会变成讨论，选择题渲染成可点选的表单。讨论可以绑定仓库里的文档，定论时自动提交入库。
- **路线图阶段**：把任务归到阶段，统计计划内完成与计划外插入；可以设置达到退出标准后自动进入下一阶段。
- **Monitor**：监视型会话。常驻运行一个 watch 脚本，按节流把输出交给 agent 分析，发现问题就建任务或通知你。
- **计划任务（scheduler）**：按 cron 定期生成任务。
- **memory**：每个角色有一份专属 memory，记录持久性的指令与偏好，你可以在界面上查看和编辑。

## 主要功能

- **多项目、多窗口**：每个窗口打开一个项目。关窗后项目可以在后台继续运行，总览窗口汇总所有项目的待回答讨论、执行中任务与异常。
- **主入口时间线**：支持搜索、过滤、回复某条消息、@ 会话 / 讨论 / 任务 / 阶段 / 仓库文件、`/` 调用 skill、粘贴图片。
- **会话管理**：查看各会话的终端（默认只读，可以切换为干预模式）、实际使用的模型、context 占用。项目空闲时自动休眠，有活时按需唤醒；遇到 token 限额自动挂起，额度恢复后继续。
- **模型 Profile 与 Model Provider**：全局定义 Provider（官方 Claude、第三方兼容端点、代理等）和 Profile 槽位，项目只需引用一个 Profile。支持按网络环境自动切换 Profile。
- **状态窗口**：解析各会话的 transcript，按项目 / agent / 任务统计 token 用量与等效金额，并显示实时消耗曲线。
- **自更新与热更新**：主分支前进后自动构建、安装并重启。只改前端的发布走热更新，各窗口原地刷新界面，不影响正在运行的会话。
- **agent 操控 Flagship**：architect 可以经 MCP 修改项目配置、会话、worker 等。每一次修改都先进入待确认队列，由你批准后才执行。
- **跨项目沟通**：不同项目的 architect 之间可以提问或请求建任务，由 app 中转。
- **手机远程**（可选）：通过自部署的中继服务和 PWA，在手机上查看进度、回答讨论、发消息。

## 环境要求

- macOS（Apple Silicon 或 Intel）
- Node `22.16.0` 与 Yarn `4.18.1`（已在 `package.json` 中固定）。推荐使用 [Volta](https://volta.sh/)，装好后 `package.json` 会自动选定版本；不用 Volta 时，也可以自行安装 Node 22.16.0 并通过 corepack 启用 Yarn 4.18.1，之后把下文命令中的 `volta run yarn` 换成 `yarn` 即可
- 已安装并登录的 [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI（`claude`）。Flagship 通过它拉起各角色会话，没有它无法运行项目
- Xcode Command Line Tools（安装依赖时要重新编译 `node-pty` 等原生模块）：`xcode-select --install`

## 已知限制

- **仅支持 macOS**：窗口、系统钥匙串（密钥加密）、代码签名与自更新都依赖 macOS，目前没有其他平台的构建。
- **界面为中文**：界面文案尚未多语言化（i18n 为单独立项）。
- **依赖本机 Claude Code 登录**：需要先在终端里完成 `claude` 的登录，或在 app 中配置好对应的 Model Provider。
- **需要 Claude Code 的使用额度**：各角色会话都会消耗额度，项目规模越大消耗越多；状态窗口可以帮你观察。

## 从源码构建与运行

```bash
git clone <仓库地址> flagship
cd flagship
volta run yarn install      # 安装依赖；postinstall 会配置 git 钩子（.githooks）
volta run yarn dev          # 以开发模式启动 app
```

常用命令：

```bash
volta run yarn lint         # ESLint（errors 必须为 0）
volta run yarn typecheck    # TypeScript 类型检查
volta run yarn test         # Vitest 单元测试
volta run yarn e2e          # Playwright + Electron 端到端冒烟测试（会先 build）
volta run yarn build        # 构建到 out/
```

提交前请自行跑一遍 `lint` / `typecheck` / `test`；改了 `src/renderer/` 或 `src/preload/` 的，还要再跑 `e2e`。

### 打包安装（维护者流程）

打包安装包与本地安装脚本依赖维护者的本机环境（代码签名证书、发布用的远端仓库、仓库外的敏感词清单），普通贡献者通常不需要执行：

```bash
bash scripts/install-local.sh [<git-ref>]   # 在临时 worktree 中构建指定 ref（默认 main）并安装 Flagship.app
bash scripts/release.sh [patch|minor|major|<x.y.z>] [--dry-run] [--no-push]
```

- 没有签名证书时，构建会回退为 ad-hoc 签名，产物可以本机运行，但不能分发给他人。
- `release.sh` 的流程：从 `main` 建发布分支，合入 `develop`，升版本号，跑全部检查；通过后快进 `main`、打 tag、同步 `develop`，最后推送到各远端。细节见 [CLAUDE.md](CLAUDE.md) 的「发布流程」。代码签名的配置见 [docs/signing.md](docs/signing.md)。

## 贡献

欢迎提交 issue 与 pull request。开发约定、检查命令与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布。

## 目录结构

```
src/
  main/        Electron 主进程：项目与会话管理、MCP 服务器、派单引擎、git、成本统计、自更新等
  preload/     preload 脚本（主进程与界面之间的桥）
  renderer/    React 界面
  shared/      主进程与界面共用的类型和逻辑
tests/         Vitest 单元测试
e2e/           Playwright 端到端测试
scripts/       发布、安装、热更新、签名、git 钩子等脚本
mobile/        手机远程 PWA
relay/         手机远程中继服务（零依赖 Node 单文件）
resources/     图标等打包资源
docs/
  requirements/  需求与设计文档
  signing.md     代码签名说明
  demo-player.md 演示播放器：把剧本做成可逐步播放的网页
demo/          演示播放器（不进 app 包）
```

## 文档

需求与设计文档在 [`docs/requirements/`](docs/requirements/)：

- [overview.md](docs/requirements/overview.md)：总体需求与核心概念
- [roadmap.md](docs/requirements/roadmap.md)：路线图、阶段小结、决策索引
- [dispatch.md](docs/requirements/dispatch.md)：任务分级与派单规则
- [discussions.md](docs/requirements/discussions.md) / [discussion-repo.md](docs/requirements/discussion-repo.md)：讨论、提问表单、讨论绑定仓库文件
- [phases.md](docs/requirements/phases.md)：路线图阶段
- [model-profiles.md](docs/requirements/model-profiles.md)：模型 Profile 与 Model Provider
- [worker-identity.md](docs/requirements/worker-identity.md)：worker 编号与显示名
- [agent-control.md](docs/requirements/agent-control.md)：agent 操控 Flagship 的工具与确认协议
- [cross-project.md](docs/requirements/cross-project.md)：跨项目沟通
- [mobile.md](docs/requirements/mobile.md)：手机远程
- [project-archive.md](docs/requirements/project-archive.md)：项目归档
- [open-source.md](docs/requirements/open-source.md)：开源相关决定
