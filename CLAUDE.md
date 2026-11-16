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
bash scripts/release.sh [patch|minor|major|<x.y.z>]   # 默认 patch
```

脚本会：从 `main` 建 `release/v<版本>` 分支 → 合并 `develop` → 升 `package.json` 版本号并提交 → 运行全部检查（install / lint / typecheck / test / build）→ 通过后让 `main` 快进到发布分支 → 打本地 tag `v<版本>`。

- 任一步失败（冲突、检查失败等）都不会动 `main`；发布分支保留以便排查，脚本会提示删除命令。
- `main` 已在某个 worktree 检出时，该工作区必须干净，否则拒绝发布。
- 不修改 `develop`，不 push（push 由人决定）。版本号遵循 semver，默认 patch。
- 界面左栏底部显示当前版本号与构建提交（如 `v0.1.0 · 82af9ab`）。

## 约定

- Node 包管理统一用 `volta run yarn`。
- TypeScript 不使用 `any`；每次改代码后跑 `volta run yarn lint`，errors 必须为 0（warnings 可暂留，`yarn lint:fix` 可自动修复）。
- 禁止 `--no-verify` 提交；禁止 `git add -f` 强制添加被 .gitignore 忽略的文件。
- token 类环境变量只放 `.env.local`（已在 .gitignore），`.env` 只放非敏感配置；以 `.env.local.example` 为模板。
- 与用户交互、文档与代码注释使用中文。
- 测试不得依赖真实耗时：需要"过一段时间"的用例用注入的时钟 / 定时器（`tests/helpers/clock.ts` 的 `manualClock`，或 `vi.useFakeTimers`），等待异步结果用 `tests/helpers/waitFor.ts` 的 `waitFor`（上限 20 秒，条件满足即返回），不要 `sleep` 一个"应该够了"的时长，也不要用 `vi.waitFor` 默认的 1 秒。
- 必须启动真实进程（git / bash / claude CLI）的测试，文件加进 `vitest.config.ts` 的 `REAL_PROCESS_FILES`（单独的 `real-process` 组：并发 2、在其余用例之后执行、超时 60 秒），并使用 `tests/helpers/timeouts.ts` 的 `REAL_PROCESS_TIMEOUT_MS`。
