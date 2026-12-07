# 参与贡献 / Contributing

感谢你对 Flagship 感兴趣。本文说明如何在自己的 Mac 上构建、运行和检查代码，以及提交改动时的约定。
（English summary at the bottom.）

## 环境要求

- **macOS**（Flagship 是 macOS 桌面应用，目前只在 macOS 上开发和测试）
- **Node.js 22.16.0**、**Yarn 4.18.1**：仓库在 `package.json` 的 `volta` 字段里声明了版本。推荐用 [Volta](https://volta.sh) 安装，Volta 会自动切换到这两个版本；不用 Volta 时，请手动安装同样的版本。
- **Xcode Command Line Tools**（`xcode-select --install`）：`node-pty` 等原生模块需要 C 工具链编译。
- **Claude Code CLI**：Flagship 启动的每个 agent 会话都是一个 `claude` 进程。运行真实应用时需要已登录的 Claude Code；跑测试时不需要，测试使用 stub。

## 安装与常用命令

```bash
# 安装依赖（postinstall 会安装 Electron、为 Electron 重编原生模块，并设置本地 pre-commit 钩子）
yarn install

# 开发模式运行应用（Electron + electron-vite 热重载）
yarn dev

# 代码检查、类型检查、单元测试
yarn lint
yarn typecheck
yarn test

# 端到端冒烟测试（Playwright + Electron，会先 build，窗口默认不显示）
yarn e2e
```

如果你安装了 Volta，上面的 `yarn` 也可以写成 `volta run yarn <命令>`，效果相同。

**提交前请至少跑过 `yarn lint`、`yarn typecheck`、`yarn test`。** 改动了 `src/renderer/` 或 `src/preload/` 下的界面代码时，还需要跑 `yarn e2e`。

## 提交前的检查

仓库根目录的 `.githooks/pre-commit`（由 `yarn install` 通过 `scripts/setup-hooks.mjs` 自动启用）会在每次提交时执行：

- 对暂存的 ts / tsx / mts / cts / mjs 文件跑 eslint；涉及 TypeScript 文件时再跑 `typecheck`；
- 敏感信息扫描（见下文「公开仓库规则」）。

纯文档、提示词或只改 `package.json` 的提交会直接放行。检查失败时请修好再提交，**不要使用 `--no-verify` 绕过**。如果钩子没有生效，运行 `node scripts/setup-hooks.mjs`，并确认 `git config core.hooksPath` 的输出是 `.githooks`。

## 分支与提交

- 从 `develop` 切出功能或修复分支，分支名用描述性的短名字，例如 `feat/xxx`、`fix/xxx`、`docs/xxx`。
- 提交信息使用 Conventional Commits 风格，格式为 `type(scope): 简短描述`，常用 type 有 `feat`、`fix`、`docs`、`refactor`、`test`、`chore`。中文或英文描述都可以，请保持一个提交只做一件事。
- 不要在提交里使用 `git add -f` 强制添加被 `.gitignore` 忽略的文件；如果确实需要追踪某个被忽略的文件，请先在 issue 里讨论并修改 `.gitignore`。
- 不要提交 `.env`、`.env.local`、密钥、证书或本机的 `settings.json`。

## 发起 Pull Request

1. 基于 `develop` 提交 PR，PR 描述请使用仓库里的模板（`.github/pull_request_template.md`）。
2. 确保 CI 之外的本地检查已经通过（见上文），并在 PR 描述中说明验证方式。
3. 涉及界面的改动，请附上关键界面的截图（`yarn e2e` 生成的截图可以直接使用）。
4. 一个 PR 尽量只解决一个问题；大的改动请先开 issue 讨论方案。

## 公开仓库规则（请务必阅读）

本仓库在 GitHub 上公开，**全部历史**任何人都能看到，一旦提交就无法收回。无论是代码、测试、文档、示例还是提交信息，请遵守：

- **不写入个人或公司信息**：不要写真实的公司名、客户名、内部系统名、内网地址或内部域名，不要写个人邮箱、手机号和账号。
- **不写入真实环境数据**：测试和示例只使用合成数据。IP 用文档保留段（如 `192.0.2.x`、`198.51.100.x`），路径用 `/repo`、`~/projects/demo` 这类占位写法，不要把自己机器上的真实日志、命令输出或绝对路径复制进仓库。
- **不写入其他项目的信息**：需要举例时用中性占位名（如 `demo`、`Project beta`）。
- 拿不准时，把它当作敏感信息，用占位写法，或先开 issue 询问。

仓库根目录的 `CLAUDE.md` 有更详细的约定，供参与开发的 AI 助手和人类贡献者共同遵守。

本地的敏感信息扫描会用维护者本机的词表检查新增内容，但它只能覆盖已知的词，**规则本身才是主要防线**。

## 其他说明

- **Volta 不是必需的**：只要 Node 与 Yarn 版本与 `package.json` 一致，直接使用 `yarn` 即可。
- **发布流程**（`scripts/release.sh`、代码签名、自动更新）依赖维护者本机的环境，外部贡献者通常不需要运行。
- 行为准则见 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)，安全问题请按 [SECURITY.md](SECURITY.md) 中的方式私下报告。

---

## English summary

Flagship is a macOS desktop app for orchestrating multiple Claude Code agent sessions.

- **Requirements:** macOS, Node.js 22.16.0 and Yarn 4.18.1 (pinned in `package.json` under `volta`; Volta is optional), Xcode Command Line Tools, and the Claude Code CLI for running the real app.
- **Setup:** `yarn install`, then `yarn dev` to run the app.
- **Checks:** `yarn lint`, `yarn typecheck`, `yarn test`, and `yarn e2e` for UI changes. Do not bypass the pre-commit hook with `--no-verify`.
- **Branches and commits:** branch from `develop`, use Conventional Commits style messages.
- **Public repository rules:** never commit company or personal information, real environment data (IPs, paths, logs), or information about other projects. Use synthetic placeholders. See `CLAUDE.md` for details.
- Report security issues privately as described in [SECURITY.md](SECURITY.md). Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
