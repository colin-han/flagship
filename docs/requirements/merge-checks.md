# 合并前检查（D-81 q1 / TK-421）

## 1. 背景

reviewer 以前只从仓库 `CLAUDE.md` 的固定标题「合并前必须通过的检查」读取检查命令。多数仓库没有这一节，结果在 flagship 以外的项目里，合并前检查几乎没跑过：一个项目 24 次合并全部没跑，另一个 143 次里有 93 次没跑。

D-81 q1 的决定：检查命令改由**项目设置**声明，创建项目时询问；没设置时才回退到 `CLAUDE.md`；已有项目由各自的 architect 向用户确认后补上。

项目打开「app 自动合并」（[lead-slot.md §5](lead-slot.md)）后，这些命令由 **app** 执行：选档规则相同，每条最长 20 分钟，失败重跑一次，仍失败才打回。打开的前提是设置了默认档命令；打开期间不能清除。

## 2. 字段：`project.json` 的 `mergeChecks`（可选）

```ts
interface MergeChecks {
  /** 默认档：按顺序执行，任一失败即打回；至少一条 */
  commands: string[]
  /** 分档：按顺序匹配，第一个命中的档生效；都不命中用默认档 */
  tiers?: {
    name: string        // 档名，项目内唯一（不分大小写）
    when: string[]      // glob（相对仓库根目录），至少一条
    commands: string[]  // 这一档的命令；空 = 这一档不跑检查，直接合并
  }[]
  /** 全量测试：合并时不跑，由 app 每晚、阶段完成前或手动运行，见 §6 */
  full?: {
    commands: { run: string; retry?: string }[]  // retry：只重跑失败的测试文件，{files} 换成文件列表
    nightly?: boolean     // 每晚运行，默认关闭
    nightlyAt?: string    // HH:mm，本机时区，默认 20:00
  }
  /** 补充说明（markdown） */
  notes?: string
}
```

上面的 `commands` / `tiers` 每次合并都跑。

flagship 仓库自己的检查分三层，见 §7。

- **选档规则**：用 `git diff --name-only <主工作分支>...<任务分支>` 列出改动的文件；按 `tiers` 的顺序逐个看，第一个「改动文件**全部**命中它的某条 glob」的档生效，都不命中用默认档 `commands`。glob 里 `*` 匹配不含 `/` 的任意字符，`**` 匹配任意多层目录（如 `docs/**`、`**/*.md`）。分档用来替代以前写死在 reviewer 模板里的「只改文档时只跑 X」。
- **直改检查 `quick`（可选，D-122 / TK-552）**：`{commands?, testCommand?, testFiles?}`，只用于 Architect 的小改动直改（[quick-change.md](quick-change.md) §5），由 **app** 执行，不进 reviewer / worker 的提示词。
  - `commands`：直改检查，按顺序执行，任一失败就不能合入；不填 = 不检查。
  - `testCommand`：运行单元测试的命令，改了或新增了单元测试时一定执行；不填时由 Architect 每次给出。
  - `testFiles`：哪些文件是单元测试（glob）；不填按常见写法（`DEFAULT_TEST_PATTERNS`）。
  - 命令里的 `{files}` 换成相关文件（`commands` 是全部改动的文件，`testCommand` 是改动的测试文件，删除的不算），文件名已按 shell 规则转义，**不能写在引号里**（会使转义失效，保存时拒绝）。
  - 只填了 `quick` 或 `full` 时 `commands` 可以为空，合并前检查仍按「没设置」处理。
- **校验**（`src/shared/mergeChecks.ts` 的 `normalizeMergeChecks`，界面、IPC、存储、agent 工具共用同一套）：
  - 命令和 glob 都必须是单行、非空字符串，逐项 trim；
  - 上限：默认档与每个分档各最多 20 条命令，每条命令 ≤500 字符；最多 10 个分档，每个分档最多 20 条 glob，每条 ≤200 字符；档名 ≤40 字符；`notes` ≤4000 字符；
  - 全量测试的命令最多 20 条、每条 ≤500 字符；`retry` 里必须有 `{files}`，且不能写在引号里；
  - 不允许出现未知字段；空的 `tiers` 和空白的 `notes` 会被省略。
- **没设置**（字段缺省）：提示词里给回退说明（见 §3）。
- **flagship 项目当前配置**（2026-12-28 核对，存于项目设置、不在仓库里）：默认档为 `install --immutable` / `check:merge`；文档档（`docs/**`、`**/*.md`、`resources/prompts/**`）只跑 install / lint / typecheck；全量测试应设为 lint、typecheck、`yarn test`、`yarn e2e`（推荐值见 `.flagship/settings-develop.json`）。分层的理由见 §7。

## 3. 注入提示词

生成提示词时，在**角色模板之后、「本项目约定」之前**插入一节「## 合并前检查（项目设置）」，只给 reviewer 和 worker：

| | 设置了 `mergeChecks` | 没设置 |
|---|---|---|
| reviewer | 写明以本节为准（与仓库 `CLAUDE.md` 冲突时以本节为准）、选档规则、各档的 glob 与命令、默认档、补充说明；在合并目录的临时分支上（TK-514）按顺序执行，任一失败即打回 | 读仓库 `CLAUDE.md` 的「合并前必须通过的检查」；仍然没有就只做合并、不跑检查，并在 `merge_result` 的 `note` 里注明「项目未声明合并前检查，未跑检查」 |
| worker | 同样的命令与分档，要求提交 `merge_request` 之前在自己的任务分支上先跑一遍 | 按仓库 `CLAUDE.md` 的同一节先跑；没有这一节就按仓库惯例跑 lint 和测试 |

- 用户内容里的 `{{` 照例打散，不会和占位符混淆。
- 本任务**没有改** `resources/prompts/reviewer.md` 的正文（由 reviewer 改版任务 TK-423 负责），只加了注入点。
- 修改后 reviewer 与 worker 的提示词版本随之变化，需要重启会话才生效；项目设置页保存后会提示重启哪些会话。

## 4. 界面

- **项目设置**：新增分区「合并检查」。默认命令、各分档的匹配规则与命令都是「每行一条」的多行输入，空行忽略；分档可以添加、删除、上下移动。**全部留空 = 清除设置**；有分档或说明但默认命令为空会提示错误，不能保存。下方「小改动直改」一组填直改检查、单元测试命令和单元测试文件规则，可以单独填写。
- **新建项目**：表单里有一个可折叠的「合并前检查（选填，可跳过）」，编辑器与设置页相同；不填就不写入这个字段。

## 5. agent 配置工具

- `flagship_project_update(mergeChecks=…)`：`null` = 清除。这些命令会被 reviewer 执行，所以和 `worktreeSetup` 一样按 **R2**（逐次确认、「30 分钟免确认」无效），确认弹窗里这一项标红。参数不合法直接报错，不进入确认。
- `flagship_project_create(mergeChecks=…)`：新项目的初始配置，确认弹窗里多一行标红的「合并前检查（会执行命令）」。
- 详见 [agent-control.md](agent-control.md)。

## 6. 全量测试（D-163）

耗时长、和单个任务关系不大的检查（如端到端测试）不在合并时跑，由 app 定期在主工作分支的一个提交上完整跑一遍。通用功能，不限测试框架；没设 `full` 的项目什么都不变。它取代了以前的「压力段」（任务标记 `stressCheck`、待跑清单、合并时让路），设计理由见 [verification-agent.md](verification-agent.md)。

**什么时候跑**（与「app 自动合并」是否打开无关）

- **每晚**：默认关闭，在项目设置里打开并选时间。上次通过后主工作分支没变就跳过；到点时 app 没开，下次打开后补跑一次。打开了每晚运行的后台项目不会因为无事可做被自动关闭。
- **阶段完成前**：阶段的任务全部结束后。没通过之前，`phase_update(status="done")`、界面上标完成、完成通知和自动进入下一阶段都不生效。当前提交已经通过、或某次通过的测试已包含这个阶段的全部改动，就直接用那次结果。
- **手动**：左栏「全量测试」，或发布横幅上的「先跑一次全量」。

**怎么跑**

- 同时只跑一次，期间的重复触发并进来。固定测开始时的那个提交，合并照常进行，互不让路。
- 在 `<worktreeRoot>/full-test` 里跑（`src/main/fullTest/fullTestDir.ts`）：app 第一次用时建，按 worktree 初始化脚本准备依赖，只在依赖变了时重装。只检出提交，不占分支；测试留下的改动跑完后清掉。目录里开始前就有未提交的改动、或路径已被别人占用时不碰它，告诉用户。会话不能叫 `full-test`。
- 每条命令最长 2 小时。本机计算资源被独占时等它结束；运行中要让出就立即停下，之后从头再跑。
- 跑的期间项目不休眠、不自动关闭，也阻止电脑休眠。
- 取消、超时、app 退出时结束命令的全部后代（含单独成组的，如 Playwright 启动的 Electron；靠启动时给的环境变量 `FLAGSHIP_CHECK_TOKEN` 找，合并检查也一样）。app 重启后先结束残余进程，再重新跑没跑完的那次。worktree 初始化钩子只在中止 / 超时时这样清理，成功后保留它启动的后台进程。e2e 模式（`FLAGSHIP_E2E=1`）的 app 发现输出管道断开就直接退出。
- 环境问题（目录建不出来、初始化失败）不算测试失败：告诉用户一次，每 30 分钟再试。

**失败处理**

- 在同一提交上重跑一次失败的：从输出里认出失败的测试（Playwright、Vitest / Jest），用该命令的 `retry` 只跑这些文件；没设 `retry`、认不出、或命令超时，就重跑整条命令。
- 第二次仍失败 = **稳定失败**，建 P0、2 级修复任务；第二次通过 = **偶发**，建 P2 任务。认不出是哪个测试时，以命令本身作为失败项。
- 已有没做完的任务在修同一个测试时，只在那个任务上追加进展，不重复建。
- 是哪个任务引起的，由接手的 worker 查；修复任务里列出上次通过以来合入的任务。
- 每次开始、结束都写一条 `full_test` 时间线事件。没通过时告诉用户；通过时只有手动开始的才告诉。

**对阶段和发布的影响**

- 只有**稳定失败**挡住阶段和发布，偶发不挡。
- 为阶段跑出的稳定失败，修复任务直接加进该阶段，阶段保持进行中，修好后再跑一次。用户取消了阶段完成前的测试时，不在同一提交上自动重跑，要手动开始。
- 有稳定失败没修好时，app 在 git common dir 写 `flagship-stress-pending`（文件名沿用旧称；每行「fix、任务号、说明」），`scripts/release.sh` 看到就拒绝发布（确需发布用 `--allow-stress-pending`），界面一键发布在确认前拦下。修复任务结束，或之后某次全量里这些测试都通过，就放开。
- 没有这类问题时可以随时手动发布：横幅和确认框显示上次全量通过后又合入了几个任务，由用户决定要不要先跑一次。测试通过不会自动发布。

**从压力段升级**：项目设置里的压力段命令原样改成全量测试命令（每晚运行关闭），在主入口说明一次；任务上的 `stressCheck` 和待跑标记读取时忽略，没做完的压力段修复任务按稳定失败处理；历史时间线照常显示。

**代码**：`src/shared/fullTest.ts`（判定与文字，主进程与界面共用）、`src/main/fullTest/`（`FullTestService`、`FullTestDir`、旧数据迁移）、`src/main/review/loggedCommands.ts`（执行命令与登记进程，和自动合并共用）、`src/main/review/testFailures.ts`（认出失败的测试）。状态存项目数据目录 `full-test.json`。

## 7. flagship 仓库的三层检查（D-127 / TK-572）

一次合并检查曾要约 8 分钟，其中 6 分钟是要启动真实 git 和脚本的耗时测试（vitest 的 `real-process` 组）。用户在 D-127 决定：这些测试合并时只跑与改动有关的，其余放进全量测试；发布前仍跑全部。

| 层 | 命令 | 内容 |
|---|---|---|
| worker 提交前 | `yarn check:merge --related` | lint、类型检查、与改动有关的普通测试和耗时测试 |
| 每次合并 | `yarn check:merge` | lint、类型检查、**全部**普通测试、与改动有关的耗时测试 |
| 全量测试 | `yarn lint`、`yarn typecheck`、`yarn test`、`yarn e2e` | 全部检查、单元测试和端到端测试 |
| 发布前 | `yarn test` | 全部测试；发布脚本与安装脚本固定用它 |

**两组测试的分工（TK-576）**：机器忙时变慢的是启动进程和读写文件，不是计算，所以两类都要少。

- **普通测试**不启动进程、不写真实磁盘：临时目录和消息数据库在内存里，git 由进程内的假实现应答（`tests/helpers/memory/`、`tests/helpers/fakeGit/`）。违反的用例会失败。
- **耗时测试**只留真正验证 git、脚本、进程和磁盘行为的用例，每个文件启动的进程数有上限（`tests/helpers/processLimit.ts`）。
- 用到 git 的测试文件两组都跑（`vitest.config.ts` 的 `BOTH_GROUPS_FILES`）：大多数用例只用假 git，标了 `both` / `realOnly` 的关键用例（合并、快进、冲突、清理、归档等）在耗时测试里用真 git 跑。
- 普通测试每个文件用一个线程，不再各启动一个进程。
- 假 git 与真 git 的一致性由 `tests/main/git/fakeGit.test.ts` 保证：同一组步骤两边各跑一遍，逐步比较退出码、输出和文件内容。

`yarn check:merge`（`scripts/check-merge.mjs`，规则在 `scripts/check-merge-lib.mjs`）：

1. lint 与两项类型检查同时跑，都结束后才往下；然后是普通测试、耗时测试。任何一项失败就停下、以退出码 1 结束，输出末尾是失败那一项的输出和名字。
2. **改动列表** = 工作区与「HEAD 和主工作分支的共同祖先」相比的差异，加上未跟踪的文件。因此在任务分支上、试合并还没提交时、合并提交之后都能用。主工作分支默认 `develop`（没有本地分支时用 `origin/develop`），用 `FLAGSHIP_CHECK_BASE` 改。
3. **选耗时测试**，任何一条命中就跑：
   - 测试文件自己改了；
   - 测试直接或间接 import 了改动的文件（vitest 的依赖图；仅类型的 import 不算，由类型检查覆盖）；
   - 对应表 `PATH_TESTS`：测试按路径执行、没有导入关系的文件（bash 脚本、命令行入口）。`scripts/` 和 `resources/bin/` 下的文件都要登记，漏登记、或测试提到了脚本却没对应上，`tests/scripts/checkMergeRules.test.ts` 会失败。
4. **拿不准就全跑**：取不到改动列表、列表为空、判断不了导入关系；改了 `package.json`、锁文件、yarn / vitest / tsconfig 配置、`tests/helpers/`、`check-merge` 自己；改了不认识的路径。
5. 输出写明跑了哪些、跳过了哪些，以及全跑的原因。

代价：相关性判断漏掉的问题会晚一些才发现，最迟在发布前被拦下。项目设置里的命令由 Architect 修改，用户确认后生效。
