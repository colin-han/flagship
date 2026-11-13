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

## 约定

- Node 包管理统一用 `volta run yarn`。
- TypeScript 不使用 `any`；每次改代码后跑 `volta run yarn lint`，errors 必须为 0（warnings 可暂留，`yarn lint:fix` 可自动修复）。
- 禁止 `--no-verify` 提交；禁止 `git add -f` 强制添加被 .gitignore 忽略的文件。
- token 类环境变量只放 `.env.local`（已在 .gitignore），`.env` 只放非敏感配置；以 `.env.local.example` 为模板。
- 与用户交互、文档与代码注释使用中文。
