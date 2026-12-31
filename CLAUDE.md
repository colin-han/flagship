# Flagship 仓库约定

## 公开仓库：不得写入公司与个人环境信息（必须遵守）

本仓库在 GitHub 上公开，**全部历史**任何人可见，写进去就收不回。所有角色（人、Architect、worker、reviewer）写文档、代码、测试、提交信息时：

- **不写其他项目的信息**：Flagship 管理的其他项目（尤其是公司项目）的名称、slug、仓库路径、分支名、需求 / 工单编号、话题或跨项目消息（`X-n`）里的内容，一律不进本仓库。需要举例时用中性占位名（如 `demo`、`elm-query`、`Project beta`）；在别的项目上暴露的 bug，只描述现象与复现方式，不写对方项目的名字和细节。
- **不写真实环境数据**：测试和示例只用合成数据——IP 用文档保留段（`192.0.2.x`、`198.51.100.x`）或 `10.0.0.1` 这类明显的假值，MAC 用本地管理地址（`02:00:5e:…`）或 `aa:bb:cc:dd:ee:ff`，路径用 `/repo`、`~/projects/demo` 这类占位；**不要把排查时看到的真实日志、命令输出、地址、路径复制进测试或文档**。
- **不写任何人的公司、客户、内部系统名称**，也不写内网地址、内部域名。
- 拿不准就当作敏感，用占位写法，或先问用户。

自动防线（见下文「本地 pre-commit 钩子」与「发布流程」）：pre-commit 与 `release.sh` 会用**本机**的敏感词清单扫描新增内容，命中即拦下。清单只存在仓库外（`FLAGSHIP_SENSITIVE_PATTERNS`，默认 `~/.config/flagship/sensitive-patterns.txt`），**绝不能把清单或清单里的词写进仓库**（写进来就等于泄露）。清单只覆盖已知的词，新出现的项目名、客户名不在其中——规则本身才是主防线，不要依赖扫描兜底。

## worktree 的依赖（TK-652 / D-157）

`scripts/worktree-setup.sh` 给 worktree 准备 `node_modules`：从检出主工作分支的主工作目录用 APFS `clonefile(2)` 整个克隆（写时复制，几乎不占磁盘），再 `yarn install --immutable`。这是本仓库自己的脚本，不是 Flagship 的功能。

- **手动运行**：在要准备的 worktree 里 `bash scripts/worktree-setup.sh`。已有 `node_modules` 时只安装；加 `--replace` 才换成克隆的——旧的先移到 worktree 外，克隆、安装、`yarn typecheck` 都通过才删，失败或中断就移回来；有进程正在使用时拒绝并列出 pid。`--replace` 在主工作目录里无效（只安装）。
- **会动主工作目录**：克隆前先在主工作目录运行 `yarn install --immutable`（只改被忽略的文件）。
- **不能克隆时**（不是 macOS、不在同一个 APFS 卷、主工作目录安装或克隆失败、等锁超时）照常安装，输出里写明原因。同一台电脑同时只运行一个（锁在 git common dir）。
- **合并检查先核对依赖（TK-720）**：`yarn check:merge` 开始前（`--list`、`--names` 除外）按内容核对 `yarn.lock`、`package.json`、`patches/` 与 `node_modules` 是否一致（`scripts/deps-check-lib.mjs`）；不一致就先 `yarn install --immutable`，失败就停下。安装记录在 `node_modules/.flagship-deps`，手动 `yarn install` 之后下次检查会再装一次。一致时核对只用毫秒级。
- **清理磁盘时保留 yarn 缓存**：安装靠它才能在几十秒内完成、不重新下载。`du` 会把克隆共享的数据重复计算，不代表实际占用。

## 合并前必须通过的检查

reviewer 在合并目录（没打开「app 自动合并」时就是它自己的 worktree）里把任务分支合并到从 develop 切出的合并临时分支 `review/TK-n-<时间戳>` 上（TK-514），按顺序执行下列命令，任一失败即打回；通过后由 app 把 develop 快进到合并临时分支的 HEAD，主工作目录（仓库目录，检出 develop）只会被这一步快进，不再出现半合并状态：

```
volta run yarn install --immutable
volta run yarn check:merge
```

项目打开「app 自动合并」（TK-557，默认关闭）后，上面由 reviewer 做的事改由 app 执行，不再有常驻 reviewer，合并目录是 `<worktreeRoot>/merge`：每条命令最长 20 分钟，失败重跑一次，仍失败才打回；重跑后通过的照常合并并通知 Architect；关联了话题的任务另做合并审查。规格见 `docs/requirements/lead-slot.md` §5。

项目设置（「合并检查」）是检查命令的准则，reviewer 与 worker 都以它为准；与本节冲突时以项目设置为准，本节只在没有设置时生效。

测试分两组（`vitest.config.ts`）：**普通测试**（`unit` 组）和**耗时测试**（`real-process` 组，要启动真实 git、脚本等进程）。检查分三层（D-127 / TK-572）：

| 什么时候 | 跑什么 |
|---|---|
| **每次合并**（合并检查段） | `yarn check:merge`：lint 与类型检查、全部普通测试、**与这次改动有关的**耗时测试 |
| **全量测试**（每晚、阶段完成前、手动） | `yarn lint`、`yarn typecheck`、`yarn test`（全部单元测试）和 `yarn e2e` |
| **发布前** | `yarn test`（两组全部测试），由发布脚本执行；`release.sh` / `install-local.sh` 不能改成只跑一部分 |

- **`check:merge` 怎么选耗时测试**：按 vitest 的导入关系（直接或间接 import 了改动的文件，`?raw` 导入也算）；测试执行的脚本等没有导入关系的，按 `scripts/check-merge-lib.mjs` 的对应表 `PATH_TESTS`。**拿不准就全跑**：取不到改动列表，或改了依赖、锁文件、vitest / tsconfig 配置、`tests/helpers/`，或改了它不认识的路径。输出里列出跑了和跳过了哪些；`yarn check:merge --list` 只列出不执行。新增 `scripts/` 或 `resources/bin/` 下的文件要登记到对应表，漏了会有测试失败提醒。
- **合并前验证（D-163，默认关闭）**：在项目设置里打开后，任务请求合并先由验证 agent 按改动选测试（含界面测试），app 在 `<worktreeRoot>/verify` 里运行；通过后合并时只跑 install、lint、类型检查，`check:merge` 只在验证没做成时执行。worker 提交前的要求不变。验证 agent 的初始 memory 在 `.flagship/verify-memory.md`；app 里有了自己的 memory 之后，改这个文件不再起作用，要在左栏「合并」页面改。`yarn check:merge --names` 列出现有规则会选的测试，给它参考。规格见 `docs/requirements/merge-checks.md` §7。
- **合并检查段**分档：只改文档 / 提示词 / 注释（改动文件全在 `docs/`、`*.md`、`resources/prompts/` 内）时只跑 install + lint + typecheck。reviewer 每条检查命令前台执行、20 分钟超时，超时按失败处理。
- **全量测试**：`e2e` 是 Playwright + Electron，脚本自己会先 `yarn build`。合并时不跑，由 app 在 `<worktreeRoot>/full-test` 里固定测 develop 的一个提交，合并照常进行：每晚（项目设置里打开后）、阶段的任务全部结束后，或在左栏「全量测试」手动开始。失败的测试重跑一次：仍失败建 P0 修复任务，修好前不能发布、阶段不能完成；重跑通过的算偶发，建 P2 任务。规格见 `docs/requirements/merge-checks.md` §6。

**worker 提交前**只跑 lint、类型检查和与改动有关的测试：`volta run yarn check:merge --related`（普通测试也只跑有关的；但读取 `src/`、`scripts/` 等目录的守护测试与改动没有导入关系，`--related` 时总是运行，名单见 `scripts/check-merge-lib.mjs` 的 `SCAN_GUARD_TESTS`，TK-615），不用跑完整的 `yarn test`，完整测试由合并时统一跑；只改文档 / 提示词时跑 lint 和 typecheck 即可。改了界面（`src/renderer/`、`src/preload/`）的任务，worker 自测时跑与改动相关的单个 spec（`volta run yarn e2e <spec>`），并在进展记录附截图路径；提交前不要求跑全量测试。

以下 e2e 运行细节对全量与单个 spec 同样适用：

- **默认无打扰**：`FLAGSHIP_E2E=1`（脚本已设置）时 app 的窗口不显示、不抢焦点、Dock 隐藏、不发系统通知，跑测试时不影响电脑上的其他操作；需要看窗口调试用 `volta run yarn e2e:headed`（`E2E_HEADED=1`）。
- **不弹 macOS 系统对话框（TK-307）**：e2e 启动 Electron 时一律带 `NO_WINDOW_RESTORE_ARGS`（`-ApplePersistenceIgnoreState YES -NSQuitAlwaysKeepsWindows NO`，只进该进程的 NSUserDefaults 参数域，不改用户全局 defaults），避免进程被强杀后下次启动 `Electron.app` 弹出“The last time you opened Electron, it unexpectedly quit while reopening windows…”；`closeApp` / 启动失败清理先 `app.exit(0)`，再 SIGTERM，仍不退出才 SIGKILL（`e2e/helpers/app.ts` 的 `terminateProcess`）。新增直接启动 Electron 的 e2e 辅助（如 `pageHost.cjs`）也必须带这组参数。
- **原生对话框默认自动应答（TK-445）**：e2e 模式（`FLAGSHIP_E2E=1`）下主进程启动时给 `dialog.showMessageBox` 装默认桩：不弹窗，直接按第一个按钮（确认）作答并记日志；`dialog.showOpenDialog` 视为取消。窗口是隐藏的，没人点原生框会让主进程里等它的流程（停止 / 关闭项目的忙碌确认、退出确认、发布确认……）永远卡住，e2e 超时且 Electron 进程残留。需要断言 / 控制应答的用例照旧在测试里再次替换 `dialog.showMessageBox`（覆盖默认桩，见 `e2e/background-project.spec.ts`）。
- **不遗留进程（TK-663）**：`closeApp` 在 app 退出后检查命令行里带本次临时目录的进程，3 秒内没退出就按 pid 结束并让用例报错。node-pty 的 `spawn-helper` 在主进程刚开终端就退出时会永远卡在打开终端设备上，由 `patches/` 里的补丁（10 秒 `alarm`）解决；升级 node-pty 时要带上补丁（`tests/main/session/spawnHelperOrphan.test.ts` 会核对）。
- 隔离：临时数据目录（`FLAGSHIP_APP_DATA_DIR`）与临时 HOME，claude CLI 用 stub，不拉起真实会话；见 `e2e/helpers/env.ts`。
- 输入一律用 Playwright 合成事件，不依赖系统焦点、不读写系统剪贴板；断言用 `expect` / `expect.poll` 自动等待，不 `sleep`。
- 产物在 `test-results/`（已在 .gitignore）：关键界面截图在 `screenshots/`，失败用例保留各窗口截图与 trace。

### 测试用时记录（本机看板 TK-631）

成套运行结束时自动写一份精简记录，供每周精简测试分析，**不要为了测量重新跑测试**。这是本仓库自己的工具（`scripts/test-timings*`），不属于 Flagship 的功能。

- **记哪些**：`yarn check:merge`（含 `--related`）、不带过滤参数的 `yarn test` / `yarn test:slow` / `yarn e2e`。单独跑某个测试文件不记；被强行杀掉的运行不记，中断的运行标 `complete: false`。
- **位置**：`<git common dir>/flagship-test-timings/`（所有 worktree 共用、不进 git），每次一个 JSON 文件；保留 60 天，总大小上限 200MB。写不了只警告，不影响测试结果。环境变量 `FLAGSHIP_TIMINGS_DIR` 可改位置。
- **格式**：`{ v, at, kind, part?, commit, dirty, durationMs, complete, ok, failedStep?, files: [{ file, ms, tests, passed, failed, ok }], cases: [{ file, name, ms, state }] }`。`cases` 只列超过 300 毫秒的和失败的；耗时测试组的文件名带 ` [real-process]` 后缀；e2e 的文件用时是其中用例用时之和。`check:merge` 有一份整体记录（`part: total`），里面每次 vitest 运行各一份（`part: vitest`）。
- **查询**：`volta run node scripts/test-timings.mjs [--days 7] [--top 20]`，列出整体用时、最慢的文件与用例（中位用时）、失败次数，以及偶发失败（同一提交、工作区干净时先失败后通过）。

## 父任务与子任务（D-128）

几个任务要一起发布、或不确定要不要的尝试，用父任务加子任务，规格见 `docs/requirements/subtasks.md`：

- 父任务有自己的分支（只在本机，不推送）。子任务从它切出、由 app 合回到它；**子任务不直接合 develop**。
- 派子任务和验收之前，app 先把 develop 合进父任务分支；有冲突或检查没过，由接手的 worker 先解决。这一步在父任务目录（`<worktreeRoot>/parent-TK-n`，app 建、app 删，会话不要进去改）里做，不占合并目录；子任务合入仍在合并目录做。
- 子任务全部合入后派 worker 验收：跑完整检查（以及父任务验收条件里写明的 e2e），再请求合并，一次合回 develop，只多一个合并提交。
- 尝试性的父任务合回前必须由用户在确认话题里选「合回」，任何自动流程和 agent 都不能代替。
- 没合回的父任务和子任务不算已发布，不进发布说明，也不拦截发布。
- 新增判断「任务已合并」的代码时要区分：子任务的 `merged` 只表示合入了父任务分支。

## 小改动直改（D-122）

「任何改代码、改文档的工作都必须对应一个任务」的例外，只有 Architect 能用，规格见 `docs/requirements/quick-change.md`：

- **条件**：功能代码增删合计少于 50 行、不超过 3 个文件（单元测试和锁文件不计，文档和配置都算）。**不适用**：改数据结构或迁移、发布脚本、依赖升级、需要 e2e 验证的界面行为。
- **做法**：`quick_change_start` 从主工作分支切独立分支 `quick/D-n-…`，改完提交（提交说明写审查话题编号 `D-n`，代替任务号；pre-commit 照常生效），`quick_change_submit` 请用户审查。app 运行项目设置「合并检查」里的直改检查；改了单元测试就一定运行它们。
- **合入**：只能由用户在审查话题里点「合入」，app 把 develop **快进**到用户看过的那个提交，与 reviewer 的合并共用发布锁和文档入库锁。develop 有新提交时，app 先把它合进直改分支，没有冲突、改动内容和用户看过的相同、检查通过就直接合入（合入的提交会多一次合并），最多试 3 次；不成就撤销合并，由 Architect 处理。合入后不补跑完整检查；之后有任务因检查失败被打回时，通知里会列出这期间合入的直改。

## 本地 pre-commit 钩子

`yarn install` 的 postinstall 会把 git 的 `core.hooksPath` 设为 `.githooks`（写在共享的 `.git/config`，所有 worktree 生效；各 worktree 用自己检出的 `.githooks`）。提交时 `scripts/pre-commit.mjs` 只对**暂存的** ts / tsx / mts / cts / mjs 文件跑 eslint，有 ts 类文件（或 tsconfig）变化时再跑 `typecheck`；纯文档 / 提示词 / package.json 提交直接放行；合并提交（reviewer 完成合并时）跳过 eslint / typecheck。**每次提交（含合并提交）都先跑敏感信息扫描**（`scripts/sensitive-scan.mjs --staged`）：暂存的新增内容与新文件路径命中本机敏感词清单就拦下，并列出命中的文件与行号；清单不存在时只警告放行（他人克隆后照常开发）。失败会拦下提交——**修好再提交，不要用 `--no-verify` 绕过**。若钩子没生效（`git config core.hooksPath` 不是 `.githooks`），运行 `node scripts/setup-hooks.mjs`。

## 发布流程

只用发布脚本发布，不要手动合并或快进 main：

```
bash scripts/release.sh [patch|minor|major|<x.y.z>] [--no-sync-develop] [--no-push] [--dry-run] [--remote <名>]... [--commit <提交>] [--allow-test-failures] [--skip-unreachable] [--catch-up]   # 默认 patch
```

脚本会：先 fetch 各目标远端并按「本地与远端已有的最大版本」算新版本号 → 从 `main` 建 `release/v<版本>` 分支 → 合入各远端 `main` → 合并 `develop` →（develop 快进到合并提交）→ 升 `package.json` 版本号并提交 → 运行全部检查（install / lint / typecheck / test / build）→ 通过后让 `main` 快进到发布临时分支 → 打本地 tag `v<版本>` →（develop 快进到 main）→ 推送 `main` 与 tag 到全部远端。

- **发布前同步远端（TK-346）**：推送前别处可能已经发布过（D-58）。脚本对会推送的远端（`--remote` 指定的或 `git remote` 全部）依次 `git fetch --no-tags <远端>`，并用 `git ls-remote --tags` 读远端 tag 名（不写入本地：本地与远端同名但指向不同的旧 tag 会让 `fetch --tags` 被拒）。
  - **版本基准** = 本地 `main`、各 `<远端>/main` 的 `package.json` 版本，与本地、各远端所有 `v*` tag 里的最大 semver；`patch|minor|major` 在它上面算，显式 `x.y.z` 必须大于它；合入后发布临时分支的 `package.json` 版本若 ≥ 新版本则报错退出。
  - **合入远端**：在发布临时分支上先合入各 `<远端>/main`（已是本地 main 祖先的跳过；领先则快进、分叉则合并提交），再合并 `develop`。选择“在发布临时分支合入”而不是先快进本地 `main`：`main` 只在检查全部通过后才动，失败不留半截状态。合入后各远端 `main` 都是发布提交的祖先，推送一律快进，仍不强推。
  - **冲突**（远端 main 与 develop）失败退出、`main` 不动，提示先在 develop 上解决（计划任务的「同步各 remote 到 develop」任务就是做这个的）。**fetch 或读 tag 失败直接报错退出，不跳过远端**（手动发布；自动发布带 `--skip-unreachable`，见下一条）。 `--no-push`（或 `FLAGSHIP_RELEASE_PUSH=0`）时不涉及远端，不 fetch，版本只按本地 `main` 与本地 tag 算。
  - `--dry-run`：只 fetch、算版本、在临时 worktree 试合并，输出 `FLAGSHIP_DRY_RUN=<版本>` 后退出；不改 `main` / `develop` / tag / 发布临时分支，不跑检查、不推送。
- **跳过连不上的远端（`--skip-unreachable`，TK-696 / D-166，只由 app 的自动发布使用）**：fetch 或读 tag 时**连不上**（网络、超时；网络操作限时 `FLAGSHIP_RELEASE_NET_TIMEOUT` 秒，默认 60）的远端跳过，其余照常发布；认证失败、仓库不存在等其他错误照旧中止，全部连不上也中止。跳过的远端按本地上次 fetch 的 `<远端>/main` 版本与本地 tag 算版本号——**看不到别处刚发布的版本，版本号可能重复**。`FLAGSHIP_PUSH_REMOTES` 里记为 `skipped`，不算失败。
  - **补推**：推送前把「远端、版本 tag」记在 `<git common dir>/flagship-release-pending`，推成功才删；之后任何一次发布都连同漏掉的 tag 一起推，只推本地发布过的版本 tag。当晚没有新内容时 app 运行 `release.sh --catch-up`，只做补推。仍不强推、不推 `develop`：远端 `main` 不是本地 `main` 的祖先就拒绝并报失败（需用户处理；确认不再补推时删掉该文件里对应的行）。落后远端还没有的提交在推送前重新做敏感信息扫描。
- **敏感信息检查（公开仓库防护）**：fetch 之后、动任何东西之前，脚本用 `scripts/sensitive-scan.mjs --commits` 扫描**这次会发布出去的提交**（推送时 = develop 与本地 main 中各远端 main 还没有的提交；`--no-push` 时 = develop 中本地 main 没有的提交）的提交信息、新增内容与新文件路径。命中本机敏感词清单就报出提交 / 文件 / 行号并中止，`main`、`develop`、远端、tag 都不动；`--dry-run` 同样扫描。清单不存在只警告；扫描脚本缺失则中止。已在远端 main 上的历史不重复扫描。
- **全量测试发现的问题没修好时拒绝发布**：git common dir 下有 `flagship-release-blocked`（app 写入：全量测试的稳定失败还没修好；旧名 `flagship-stress-pending` 仍认）时，脚本在前置校验阶段报错退出并列出修复任务；确需发布用 `--allow-test-failures`（旧名 `--allow-stress-pending`）。界面一键发布在确认前同样拦下；没有这类问题时，显示上次全量通过后又合入了几个任务，由用户决定要不要先跑一次。详见 `docs/requirements/merge-checks.md` §6。
- **指定发布哪个提交（`--commit`，TK-686）**：必须是 `develop` 当前或更早的提交，合并、敏感信息扫描、版本号计算都以它为准。`develop` 已有更新的提交时不动 `develop`（`FLAGSHIP_DEVELOP_SYNC=skipped`），版本号提交留在 `main`，下一次发布把 `develop` 合进发布临时分支时带上。app 的「每晚全量通过后自动发布」用的就是它。
- 任一步失败（冲突、检查失败等）都不会动 `main`；发布临时分支保留以便排查，脚本会提示删除命令。
  - 同名发布临时分支 `release/v<版本>` 是上次失败的遗留时，下次发布会自动改名为 `release/v<版本>-failed-<时间戳>` 留档并重新发布，只保留最近 3 个 `-failed-` 分支。发布与否只认 tag：「分支是 `main` 的祖先」不说明版本发布过（遗留分支可能恰好指向当时 `main` 的位置）；tag `v<版本>` 已存在（该版本发布过）或遗留分支被 worktree 检出则报错退出。
  - 发布前先预检本机 C 工具链（`cc` 能否链接空程序，`install` 要重编原生模块）；失败立即退出并提示（`FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK=1` 跳过）。
- `main` 已在某个 worktree 检出时，该工作区必须干净，否则拒绝发布。
- **develop 只会被快进，绝不产生新提交**，分两步：① 发布临时分支合并 `develop` 得到合并提交 M 后（升版本号与检查之前）立即把 `develop` 快进到 M，发布期间 reviewer 新合并的任务直接建立在 M 之上、不会分叉；② `main` 快进并打 tag 后再把 `develop` 快进到 `main`（带上版本号提交），使 `develop == main`。
  - 快进的前提：`develop` 是目标提交的祖先；`develop` 在某个 worktree 检出（flagship 为仓库目录，即主工作目录；合并目录从不检出 develop）时，该目录必须干净且没有 `MERGE_HEAD`，在那里执行 `git merge --ff-only`；未检出时用 `git update-ref`（带旧值保护）。
  - 前提不满足（发布期间 develop 有新提交 / 主工作目录脏或正在合并）就**不动 develop**，只输出提示，脚本仍以 0 退出（发布本身已完成）；界面一键发布的完成提示会显示同步结果与原因。`--no-sync-develop` 跳过这两步。
  - 同步期间脚本创建 `.git/flagship-release.lock`（退出时删除），app 看到它会暂缓把 reviewer 验证过的合并快进到 develop（锁消失后自动快进）。
  - app 正在主工作目录写入文档（话题定论入库 / 改路径，D-74；原 Artifact 写入）时有 `.git/flagship-artifact.lock`（TK-339）：同步前先等它消失（最多 `ARTIFACT_LOCK_WAIT` 秒，默认 60），仍在就不动 develop；app 看到发布锁也会让路。
  - **推送（agent 唯一被授权的 push）**：发布成功（main 快进、打 tag、同步 develop）之后，脚本**默认推送到 `git remote` 列出的全部远端**（按名字排序逐个推；本仓库有 `origin` 与 `github`）：每个远端先 `git push <remote> main:main`，再 `git push <remote> refs/tags/v<版本>`，不加 `--force` / `-u`，不改 git 配置，**不推 develop**。某个远端的 main 不是本地 main 的祖先（被别人更新过）时，**该远端**拒绝、绝不强推，其余远端照常推完。只要有远端失败，整体 `FLAGSHIP_PUSH=failed`（`FLAGSHIP_PUSH_REASON` 逐个列出失败的远端与原因），不回滚本地发布，脚本以**退出码 3** 结束并逐个远端提示重试命令（如 `git push github main v<版本>`）；没有任何远端则跳过。输出行 `FLAGSHIP_PUSH_REMOTES=origin:pushed,github:failed` 列出每个远端的结果，界面完成提示按远端分别显示。`--no-push` 或环境变量 `FLAGSHIP_RELEASE_PUSH=0` 跳过推送；`--remote <名>` 可重复，只推这些远端，指定的远端不存在则在发布开始前报错退出（`--no-push` 时不检查）。除此之外，agent 在任何场景都**永不 push**。唯一的例外不由 agent 执行：用户在项目设置里打开「合入后推送工作分支」（默认关闭，TK-714）后，**由 app** 在任务合入后推送工作分支，不强制、不推标签，见 `docs/requirements/multi-repo.md` §3.8。它不做发布脚本的敏感信息扫描，而本仓库是公开的，打开前要先考虑这一点。界面一键发布的完成提示会显示推送状态（成功 / 跳过 / 失败及原因）；推送失败不影响本地发布与 app 自动更新。
  - 版本号遵循 semver，默认 patch。
- **验证标记（TK-228）**：全部检查通过后（main 快进前）脚本写 `<git common dir>/flagship-verified/<发布提交 sha>`（内容为时间与脚本版本，保留最近 20 个）。app 自动更新安装该提交时检测到标记，就**不设** `FLAGSHIP_INSTALL_RUN_CHECKS`（`install-local.sh` 只做 `install --immutable` 与 `dist:release`）；横幅与日志写明“已由发布脚本验证，跳过重复检查”。没有标记（如有人手动推进了 main）照旧跑 lint / typecheck / test。`install-local.sh` 在日志里打印各阶段耗时（install / 检查 / 构建与签名 / 安装），app 日志记录构建安装总耗时与“安装完成到重启生效”的闸门等待。
- bash 脚本须兼容 macOS 自带 bash 3.2：`set -u` 下可能为空的数组一律用 `${ARR[@]+"${ARR[@]}"}` 展开。
- agent 会话（经 volta 拉起）里裸 `node` 不可用：会话环境带着 volta 的递归保护变量 `_VOLTA_TOOL_RECURSION`，此时 `node` 解析不到项目 pin、本机又没有默认 runtime，报「Node is not available」。`scripts/` 下的 shell 脚本执行 node 一律用 `NODE_CMD`（有 volta 时 `volta run node`，否则 `node`），与 `YARN_CMD`（`volta run yarn`）同一写法，不要直接写裸 `node` 调用。
- 界面左栏底部显示当前版本号，构建提交是旁边的图标，悬停显示 hash。

### 发现新版本后的安装与重启

发布分支前进后一律完整安装：运行 `scripts/install-local.sh` 构建、安装，再重启 app。窗口始终加载 app 自带的界面。只改界面时热更新（D-24）已删除（D-151）；app 启动时会删掉旧版留在数据目录里的 `renderer-overlay/`（只删真实目录，不跟随符号链接）。

- **重启闸门（TK-52）**：有未提交输入时等待，清空后倒计时 10 秒再重启。
- **可取消（TK-444）**：等待与倒计时的提示框带「取消」；点击后本次自动重启取消、所有窗口提示框关闭，新版本保持「已就绪，待手动重启」，顶部横幅保留「立即重启」（手动重启仍先启动回滚守护）；之后检测到**更新的**提交时按正常流程重新提示。取消写日志与 app 自身项目时间线。

## 定期同步远端（D-3）

- 计划任务 S-1 每天 19:00 派单「同步远端」任务，唯一允许的动作是运行 `scripts/sync-remote.sh`：把 `origin` 上的新提交快进合并到本地 `main` / `develop`（在任意 worktree 里都能运行）。**只拉取、只快进、永不 push**。
- 这是「develop 只由 app 快进 reviewer 验证过的合并」纪律的**唯一例外，且只允许通过这个脚本**：脚本只做快进（检出的分支在该目录干净且无进行中合并时 `git merge --ff-only`，未检出时带旧值保护的 `git update-ref`），任何无法安全快进的情形（分叉、工作区脏、发布锁存在、app 正在写仓库文档即 artifact 锁存在、fetch 失败）都以非 0 退出码结束且不改任何引用，不做任何修复。遇到这种任务时不要自己手动 merge / pull / push，脚本输出 `SYNC_ISSUE=` 时按 app 生成的排查任务处理。
- 脚本输出约定：成功 `SYNC_OK updated=<分支列表或 none> skipped=<分支列表>`（退出码 0）；失败 `SYNC_ISSUE=<代码> <说明>`（退出码 2）。
- **develop 对齐 main（D-13，本机看板 TK-81）**：前面的快进全部成功后，若本地 `develop` 落后本地 `main` 且是它的祖先（两台机器轮流发布后远端 develop 不跟随发布，本机 develop 会落后），脚本把 `develop` 纯快进到 `main`（同样的安全前提），输出加进 `updated` 并另输出 `DEVELOP_SYNCED_TO_MAIN=1`。这一步尽力而为：主工作目录工作区不干净 / 快进失败时只输出 `DEVELOP_SYNC=skipped-dirty|skipped-failed <原因>`，不影响退出码；`develop` 有本机的新提交（不是 `main` 的祖先）时不动也不报错——那些提交会在下次发布时合进 `main`。

## 约定

- Node 包管理统一用 `volta run yarn`。
- 渲染层样式按领域放在 `src/renderer/styles/NN-<领域>.css`，入口 `src/renderer/styles.css` 只保留有序的 `@import`（层叠顺序 = 导入顺序，不要调整已有顺序）：新功能的样式写进对应领域的文件，没有合适的领域就新建一个文件并追加到入口末尾，不要往入口里直接写规则（避免并行任务在同一个文件上冲突）。
- TypeScript 不使用 `any`；每次改代码后跑 `volta run yarn lint`，errors 必须为 0（warnings 可暂留，`yarn lint:fix` 可自动修复）。
- **仓库目录与主工作目录**：除发布与项目创建 / 预检外，Flagship 不读写仓库目录（项目配置的 `repoPath`）的工作区；按主工作分支读写文件、提交一律在**主工作目录**（检出主工作分支的目录，解析见 `src/main/git/integrationDir.ts`）里进行——两者可能不是同一个目录。新增用到 `repoPath` 的代码时先判断它是否读写工作区：是就改用主工作目录，不是就在 `tests/helpers/repoPathRegistry.ts` 登记并写明理由（守护测试会核对）。
- **时间线事件按 `action` 识别**（TK-730）：写事件时填 `FlagshipEvent.action`，读取时用 `src/shared/eventAction.ts` 的 `eventAction(e)`；不匹配 `text`（守护测试 `tests/main/eventTextGuard.test.ts`），见 `docs/requirements/domain-models.md`。
- **给会话发消息一律用 `InjectionService.deliver`，只选消息类别**（用户的话 / 必须送达的通知 / 可以丢的提醒等，`src/main/project/delivery.ts`），用法见 `docs/requirements/domain-models.md`「模型 1」（TK-729）。
- **app 管理的目录**（合并、全量测试、验证、试跑、父任务目录）的登记、重名、列目录、依赖重装判断只在 `src/main/git/appDirs.ts`：不要在别处拼这些路径或登记文件名（守护测试 `tests/main/appDirsGuard.test.ts`），见 `docs/requirements/domain-models.md`「模型 5」。
- **一次性 `claude -p` 只在 `src/main/session/oneShotClaude.ts` 启动**（只读参数、禁读密钥、超时、进程清理、记用量都在这里，TK-734；守护测试 `tests/main/oneShotGuard.test.ts`），见 `docs/requirements/domain-models.md`「模型 6」。
- **会话状态只用 `src/shared/sessionState.ts` 判断**（是否活着 / 在忙 / 异常、状态名称，TK-731）：不要另写状态集合或名称表（守护测试 `tests/main/sessionStateGuard.test.ts`），见 `docs/requirements/domain-models.md`「模型 4」。
- **任务状态只用 `packages/board-core/src/taskStatus.ts` 判断和命名，改状态只走 `src/main/store/taskStatus.ts` 的 `setTaskStatus`**（TK-732，守护测试 `tests/main/taskStatusGuard.test.ts`），见 `docs/requirements/domain-models.md`「模型 3」。
- **合并检查（`mergeChecks`）有哪些字段只在 `src/shared/mergeCheckFields.ts` 定义**（TK-723）：校验和 MCP 工具的参数都由它得出，不要另写一份，见 `docs/requirements/domain-models.md`「模型 7」；守护测试 `tests/main/mergeChecksGuard.test.ts`（TK-741）。
- **主进程里启动一次性子进程一律用 `src/main/proc/boundedExec.ts` 的 `execBounded`**（TK-564），不直接用 `execFile`：后者没设超时会一直等，设了 `timeout` 也只发 SIGTERM，子进程不退出就永远不回调。
- 禁止 `--no-verify` 提交；禁止 `git add -f` 强制添加被 .gitignore 忽略的文件。
- token 类变量（API key、secret 等）只存在 app 的密钥库里（设置页填写，经 Electron `safeStorage` / 系统钥匙串加密存于数据目录 `secrets.json`），不进 `settings.json`、日志、仓库，界面不回显；`.env.local` 已废弃（首次启动自动导入密钥库并改名 `.env.local.migrated`），`.env.local` 仍保留在 .gitignore 里以防旧文件误提交。`.env` 只放非敏感配置。
- 与用户交互、文档与代码注释使用中文。
- 用词以 `docs/requirements/glossary.md`（名词表）为准，新增概念先加进名词表（TK-717）。
- 测试不得依赖真实耗时：需要"过一段时间"的用例用注入的时钟 / 定时器（`tests/helpers/clock.ts` 的 `manualClock`，或 `vi.useFakeTimers`），等待异步结果用 `tests/helpers/waitFor.ts` 的 `waitFor`（上限 20 秒，条件满足即返回），不要 `sleep` 一个"应该够了"的时长，也不要用 `vi.waitFor` 默认的 1 秒。
- **测试尽量少启动进程、少写临时文件（TK-576）**：机器忙时，慢下来的正是这两类操作，数量多了整台电脑都会卡。
  - **普通测试不启动进程、不写真实磁盘**：`tests/helpers/memory/setup.ts` 把 `tmpdir()` 下的文件和消息数据库放进内存，git 由 `tests/helpers/fakeGit/` 应答，用例照常 `import 'node:fs'` 和 `child_process`，不用改写。启动其他命令、或写到 `tmpdir()` 之外的用例会直接失败。
  - 只是**用到** git 的测试写成普通测试。假 git 不支持的命令会报错，补上时要在 `tests/main/git/fakeGit.test.ts` 加对照步骤（同一组步骤对真假两边各跑一遍，结果必须一致）。
  - 只有真的在验证 git、脚本、进程或磁盘行为（合并、快进、冲突、工作区清理、发布脚本、崩溃恢复）时才放进耗时测试，每种关键行为留一条，不重复场景。
  - 用到 git 的测试文件列在 `vitest.config.ts` 的 `BOTH_GROUPS_FILES`，两组都会跑它：默认的 `it` 只在普通测试里用假 git 跑，关键用例写 `both`（真假各跑一遍）或 `realOnly`（依赖真实进程、钩子），见 `tests/helpers/realGit.ts`。
  - 耗时测试每个文件启动的进程数有上限（`tests/helpers/processLimit.ts`），超过就失败。先想办法减少，确实需要再调整上限。
- 必须启动真实进程（git / bash / claude CLI）的测试，文件加进 `vitest.config.ts` 的 `REAL_PROCESS_FILES`（单独的 `real-process` 组：并发 2、在其余用例之后执行、超时 120 秒），并使用 `tests/helpers/timeouts.ts` 的 `REAL_PROCESS_TIMEOUT_MS`。不要放进 `unit` 组：那里并发 4、超时 30 秒，机器忙时启动进程变慢就会偶发超时。
- 测试进程的 git 由 `tests/helpers/gitEnv.ts` 设置（TK-572）：macOS 上绕过 `/usr/bin/git` 转发程序直接用真正的 git，并关掉落盘与后台清理，只对测试进程生效。每个用例都要建仓库时，先建一次再用 `tests/helpers/repoTemplate.ts` 拷贝（例：`tests/main/git/appMerger.test.ts`）。被测脚本里的等待时长要能由环境变量缩短，不要让用例等真实时间。
- **看板编号撞号（D-5）**：本机看板独立于主开发机的看板，两边 TK-n / D-n / P-n 编号各自计数、互相撞号（主开发机看板编号已用到 TK-332 ~ TK-399+，本机编号较小且从 TK-1 重新开始）。文档或提交说明里引用**本机**看板的对象时写明「本机看板 TK-n」；引用主开发机看板的编号（如上文多处 `TK-nnn`）视语境可写「主看板 TK-n」以区分。
