# 选测试的规律

只写可复用的规律，不写流水账。

## 总是要选

这些测试直接读源码目录，和改动没有导入关系，按导入关系找不到。改了 `src/`、`scripts/`、`resources/`、`packages/` 就都选上，很快：

- `packages/board-core/tests/boundary.test.ts`
- `tests/main/project/prompts.test.ts`
- `tests/main/repoPathGuard.test.ts`
- `tests/renderer/stylesLayout.test.ts`
- `tests/scripts/checkMergeRules.test.ts`

## 按路径找测试

- 参考结果按导入关系列出，普通测试（`tests/`、`packages/*/tests/`）一般全部采用；一个文件通常不到几秒。
- 脚本没有导入关系，按下面对应：
  - `scripts/release.sh`、`scripts/sensitive-scan*` → `tests/main/update/releaseScript.test.ts`；后者再加 `tests/scripts/sensitiveScanCli.test.ts`
  - `scripts/install-local.sh` → `tests/main/update/installScripts.test.ts`
  - `scripts/update-watchdog.sh` → `tests/scripts/updateWatchdog.test.ts`
  - `scripts/sign-mac.sh` → `tests/scripts/signMac.test.ts`
  - `scripts/sync-remote.sh` → `tests/scripts/syncRemote.test.ts`
  - `scripts/resource-check*` → `tests/scripts/resourceCheckCli.test.ts`
  - `scripts/worktree-setup*` → `tests/scripts/worktreeSetupScript.test.ts`
  - `resources/bin/flagship`、`src/main/cli.ts` → `tests/main/external/cli.test.ts`
  - `resources/bin/hang-guard.sh` → `tests/scripts/hangGuard.test.ts`
- 改了依赖、锁文件、`vitest.config.ts`、`tsconfig*.json`、`tests/helpers/`：影响所有单元测试，选 `tests/**` 和 `packages/*/tests/**`。
- 改了 `e2e/helpers/`、`playwright.config.ts`、`src/preload/`：影响很多界面测试，按改动的内容多选几个 spec。

## 界面测试（`e2e/`）

参考结果不含界面测试，要自己找：在 `e2e/` 里搜改动用到的 `data-testid`、界面文字、功能名。每个 spec 一般 5–60 秒，拿不准就选上。

- 新增或改了 `e2e/` 里的 spec：一定选它自己。
- 增加、改长快捷键或它的说明（`shortcutRegistry`、快捷键弹层样式）→ `e2e/shortcuts-columns.spec.ts`。列表变高会超出弹层，发生过两次。
- 改了讨论、任务的分区、折叠、排序或按时间归类的规则 → 所有在右栏操作讨论、任务行的 spec，至少 `e2e/board-menu.spec.ts`。测试夹具里的旧时间戳会让行换到别的分区，发生过一次。
- 改了窗口、标题栏、全屏 → `e2e/titlebar.spec.ts`、`e2e/titlebar-status.spec.ts`。e2e 的窗口是隐藏的，依赖系统全屏、焦点的用例在别的目录里可能稳定失败，发生过一次。
