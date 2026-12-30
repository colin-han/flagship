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
  /** 压力段（D-89 / TK-438）：只在任务标记了 stressCheck 时需要，且合并时不跑，见 §6 */
  stress?: { commands: string[] }
  /** 补充说明（markdown） */
  notes?: string
}
```

上面的 `commands` / `tiers` 是**轻量段**：每次合并都跑。

flagship 仓库自己的检查分三层，见 §7。

- **选档规则**：用 `git diff --name-only <主工作分支>...<任务分支>` 列出改动的文件；按 `tiers` 的顺序逐个看，第一个「改动文件**全部**命中它的某条 glob」的档生效，都不命中用默认档 `commands`。glob 里 `*` 匹配不含 `/` 的任意字符，`**` 匹配任意多层目录（如 `docs/**`、`**/*.md`）。分档用来替代以前写死在 reviewer 模板里的「只改文档时只跑 X」。
- **直改检查 `quick`（可选，D-122 / TK-552）**：`{commands?, testCommand?, testFiles?}`，只用于 Architect 的小改动直改（[quick-change.md](quick-change.md) §5），由 **app** 执行，不进 reviewer / worker 的提示词。
  - `commands`：直改检查，按顺序执行，任一失败就不能合入；不填 = 不检查。
  - `testCommand`：运行单元测试的命令，改了或新增了单元测试时一定执行；不填时由 Architect 每次给出。
  - `testFiles`：哪些文件是单元测试（glob）；不填按常见写法（`DEFAULT_TEST_PATTERNS`）。
  - 命令里的 `{files}` 换成相关文件（`commands` 是全部改动的文件，`testCommand` 是改动的测试文件，删除的不算），文件名已按 shell 规则转义，**不能写在引号里**（会使转义失效，保存时拒绝）。
  - 只填了 `quick` 时 `commands` 可以为空，合并前检查仍按「没设置」处理。
- **校验**（`src/shared/mergeChecks.ts` 的 `normalizeMergeChecks`，界面、IPC、存储、agent 工具共用同一套）：
  - 命令和 glob 都必须是单行、非空字符串，逐项 trim；
  - 上限：默认档与每个分档各最多 20 条命令，每条命令 ≤500 字符；最多 10 个分档，每个分档最多 20 条 glob，每条 ≤200 字符；档名 ≤40 字符；`notes` ≤4000 字符；
  - 压力段的命令同样最多 20 条、每条 ≤500 字符；空的压力段会被省略；
  - 不允许出现未知字段；空的 `tiers` 和空白的 `notes` 会被省略。
- **没设置**（字段缺省）：提示词里给回退说明（见 §3）。
- **flagship 项目当前配置**（2026-12-28 核对，存于项目设置、不在仓库里）：默认档为 `install --immutable` / `check:merge`；文档档（`docs/**`、`**/*.md`、`resources/prompts/**`）只跑 install / lint / typecheck；压力段为 `yarn test:slow`、`yarn e2e`，只对标了 stressCheck 的任务在合并后补跑。分层的理由见 §7。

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

## 6. 压力段（D-89 / TK-438）

耗时长、和单个任务关系不大的检查（如端到端测试）不放进轻量段逐个跑，而是作为**压力段**在合并后集中补跑。

- **是否需要**：只看任务上的 `stressCheck` 标记（`task_create` / `task_update` 的参数，仅 architect / task-manager 可设；用户可在任务详情「派单要求」里勾选）。源码与默认配置里**没有**按改动路径自动判断的规则：哪些任务需要压力段属于项目约定，由 architect 记在项目 memory 里，据此建任务时打标记。压力段的分段变了，architect 通知 reviewer 记进它的 memory。
- **合并时不跑**：reviewer 只跑轻量段。任务合并（`merge_result merged=true`）后，标记了 `stressCheck` 且项目声明了压力段命令时，app 在任务上记 `stressPending`（含合并提交），即进入**待跑清单**。没声明压力段的项目不记。
- **父任务与子任务**（[subtasks.md](subtasks.md)）：都不进待跑清单、不拦截发布；压力段由验收的 worker 在父任务分支上跑，跑过才合回主工作分支。
- **空闲补跑**：没有 `review` 任务、没有正在跑的压力段、清单不为空时，app 向 reviewer 注入「压力段待跑」（休眠先唤醒；同一批只通知一次，30 分钟后仍没开始再提醒）。reviewer 在合并目录里切到主工作分支最新提交（`git switch --detach`，不占用主工作目录，TK-514）用 `stress_run(action="start")` 开始（覆盖当前全部待跑项）→ 按顺序跑压力段命令 → `stress_run(action="finish", passed, failedTests?, output?, screenshots?, note?)`。跑的过程中又来了合并请求，reviewer 先合并。
- **app 自动合并打开时**：不通知 reviewer，由 app 在没有合并排队时补跑，失败重跑一次；来了合并请求（含子任务合入父任务分支）就停下让路，不限次数，全部合并完再重跑（D-159）；派子任务前同步主线在父任务目录里做，不用让路，两者可以同时跑（D-161）。失败用例从 Playwright / Vitest 的输出里识别，认不出时以命令本身作为失败项。`stress_run` 工具不再使用。
- **中止与收尾（本机看板 TK-575）**：让路、取消、超时、关开关、app 退出时，结束检查命令的全部后代（含单独成组的，如 Playwright 启动的 Electron）；命令正常结束后和 app 重启后，靠启动时给它的环境变量标记 `FLAGSHIP_CHECK_TOKEN` 找到残留。worktree 初始化钩子只在中止 / 超时时这样清理，成功后保留它启动的后台进程。e2e 模式（`FLAGSHIP_E2E=1`）的 app 发现输出管道断开就直接退出。
- **结果**：通过 → 清掉覆盖的待跑项。失败 → **不打回、不回滚**，同样清掉覆盖项；新出现的失败用例由 app 建一个 P0、2 级的修复任务（正文含失败用例、截图、输出末尾、覆盖的任务；本身也标记 `stressCheck`，合并后再补跑一次验证）；已在未完成修复任务里的用例算已知失败，只在那个任务上追加进展。每次开始 / 结束都写一条 `stress_check` 时间线事件（覆盖的任务、结果、耗时）。
- **重启恢复**：正在跑的那一次存在项目数据目录 `stress-run.json`；reviewer 重启后 `stress_run(action="status")` 可查，重新 `start` 沿用编号。
- **门槛**：待跑清单不为空，或有未收尾的修复任务时，压力段「未清零」：
  - **发布**：app 在 git common dir 写 `flagship-stress-pending`（每行一项），`scripts/release.sh` 看到就拒绝发布（确需发布用 `--allow-stress-pending`）；界面一键发布在弹确认框前就拦下并说明原因。清零后 app 删除该文件。
  - **阶段**：阶段完成检测与 autoAdvance 不触发，`phase_update(status="done")` 被拒绝；路线图上进行中的阶段显示「压力段未清零」。
- **界面**：左栏 reviewer 行显示「压力段：覆盖 TK-a +N（已 n 分钟）」（app 自动合并时在「合并」一行显示）；巡检超过合并超时阈值提示「压力段长时间未完成」。
- **代码**：`src/shared/stress.ts`（门槛判定，主进程与界面共用）、`src/main/project/stressRuns.ts`（`StressService`）、`src/main/mcp/tools.ts`（`stress_run`、`stressCheck`）、`scripts/release.sh`。

## 7. flagship 仓库的三层检查（D-127 / TK-572）

一次合并检查曾要约 8 分钟，其中 6 分钟是要启动真实 git 和脚本的耗时测试（vitest 的 `real-process` 组）。用户在 D-127 决定：这些测试合并时只跑与改动有关的，其余放进压力段；发布前仍跑全部。

| 层 | 命令 | 内容 |
|---|---|---|
| worker 提交前 | `yarn check:merge --related` | lint、类型检查、与改动有关的普通测试和耗时测试 |
| 每次合并 | `yarn check:merge` | lint、类型检查、**全部**普通测试、与改动有关的耗时测试 |
| 压力段 | `yarn test:slow`、`yarn e2e` | 全部耗时测试、端到端测试 |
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
