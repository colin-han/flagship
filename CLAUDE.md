# Flagship 仓库约定

## 合并前必须通过的检查

reviewer 合并任务分支前，按顺序在集成目录执行下列命令，任一失败即打回：

```
volta run yarn install --immutable
volta run yarn lint
volta run yarn typecheck
volta run yarn test
```

提交前请在任务分支上先自行跑过同样的检查。

## 发布流程

只用发布脚本发布，不要手动合并或快进 main：

```
bash scripts/release.sh [patch|minor|major|<x.y.z>] [--no-sync-develop] [--no-push] [--remote <名>]   # 默认 patch
```

脚本会：从 `main` 建 `release/v<版本>` 分支 → 合并 `develop` →（develop 快进到合并提交）→ 升 `package.json` 版本号并提交 → 运行全部检查（install / lint / typecheck / test / build）→ 通过后让 `main` 快进到发布分支 → 打本地 tag `v<版本>` →（develop 快进到 main）→ 推送 `main` 与 tag 到远端。

- 任一步失败（冲突、检查失败等）都不会动 `main`；发布分支保留以便排查，脚本会提示删除命令。
  - 同名发布分支 `release/v<版本>` 是上次失败的遗留（未合入 `main`、未被 worktree 检出）时，下次发布会自动改名为 `release/v<版本>-failed-<时间戳>` 留档并重新发布，只保留最近 3 个 `-failed-` 分支；已合入 `main` 或被 worktree 检出则报错退出。
  - 发布前先预检本机 C 工具链（`cc` 能否链接空程序，`install` 要重编原生模块）；失败立即退出并提示（`FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK=1` 跳过）。
- `main` 已在某个 worktree 检出时，该工作区必须干净，否则拒绝发布。
- **develop 只会被快进，绝不产生新提交**，分两步：① 发布分支合并 `develop` 得到合并提交 M 后（升版本号与检查之前）立即把 `develop` 快进到 M，发布期间 reviewer 新合并的任务直接建立在 M 之上、不会分叉；② `main` 快进并打 tag 后再把 `develop` 快进到 `main`（带上版本号提交），使 `develop == main`。
  - 快进的前提：`develop` 是目标提交的祖先；`develop` 在某个 worktree 检出（flagship 为仓库根目录，即 reviewer 的集成目录）时，该目录必须干净且没有 `MERGE_HEAD`，在那里执行 `git merge --ff-only`；未检出时用 `git update-ref`（带旧值保护）。
  - 前提不满足（发布期间 develop 有新提交 / 集成目录脏或正在合并）就**不动 develop**，只输出提示，脚本仍以 0 退出（发布本身已完成）；界面一键发布的完成提示会显示同步结果与原因。`--no-sync-develop` 跳过这两步。
  - 同步期间脚本创建 `.git/flagship-release.lock`（退出时删除），reviewer 看到它会暂缓合并。
  - **推送（唯一被授权的 push）**：发布成功（main 快进、打 tag、同步 develop）之后脚本执行 `git push <remote> main:main` 与 `git push <remote> refs/tags/v<版本>`，不加 `--force` / `-u`，不改 git 配置，**不推 develop**。远端 main 不是本地 main 的祖先（远端被别人更新过）时拒绝，绝不强推；推送失败不回滚本地发布，脚本以退出码 3 结束并提示重试命令（`git push origin main v<版本>`）；远端不存在则跳过。`--no-push` 或环境变量 `FLAGSHIP_RELEASE_PUSH=0` 跳过推送，`--remote <名>` 指定远端（默认 `origin`）。除此之外，agent 在任何场景都**永不 push**。界面一键发布的完成提示会显示推送状态（成功 / 跳过 / 失败及原因）；推送失败不影响本地发布与 app 自动更新。
  - 版本号遵循 semver，默认 patch。
- 界面左栏底部显示当前版本号与构建提交（如 `v0.1.0 · 82af9ab`）。

## 约定

- Node 包管理统一用 `volta run yarn`。
- TypeScript 不使用 `any`；每次改代码后跑 `volta run yarn lint`，errors 必须为 0（warnings 可暂留，`yarn lint:fix` 可自动修复）。
- 禁止 `--no-verify` 提交；禁止 `git add -f` 强制添加被 .gitignore 忽略的文件。
- token 类环境变量只放 `.env.local`（已在 .gitignore），`.env` 只放非敏感配置；以 `.env.local.example` 为模板。
- 与用户交互、文档与代码注释使用中文。
- 测试不得依赖真实耗时：需要"过一段时间"的用例用注入的时钟 / 定时器（`tests/helpers/clock.ts` 的 `manualClock`，或 `vi.useFakeTimers`），等待异步结果用 `tests/helpers/waitFor.ts` 的 `waitFor`（上限 20 秒，条件满足即返回），不要 `sleep` 一个"应该够了"的时长，也不要用 `vi.waitFor` 默认的 1 秒。
- 必须启动真实进程（git / bash / claude CLI）的测试，文件加进 `vitest.config.ts` 的 `REAL_PROCESS_FILES`（单独的 `real-process` 组：并发 2、在其余用例之后执行、超时 60 秒），并使用 `tests/helpers/timeouts.ts` 的 `REAL_PROCESS_TIMEOUT_MS`。
