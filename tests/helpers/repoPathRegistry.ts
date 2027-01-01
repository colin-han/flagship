/**
 * 仓库目录使用登记表（本机看板 TK-48）。
 *
 * 规则（用户指令，2026-12-17）：**Flagship 除了发布功能，其他功能不应该动仓库目录，都应该在主工作分支所在的 worktree（主工作目录）中。**
 * 主工作目录 = 检出主工作分支的目录（`src/main/git/mainWorkDir.ts`），不一定等于项目的仓库目录 `repoPath`。
 *
 * 项目的仓库目录在代码里只以 `repoPath` 这个名字出现，所以守护测试（tests/main/repoPathGuard.test.ts）用 TypeScript 的语法解析数出
 * `src/main`、`src/preload`、`src/renderer` 每个文件里名为 `repoPath` 的标识符个数（注释与字符串不算），与下表逐一比对：
 * 文件没登记、或多一处少一处都失败。新增一处 `repoPath` 时先问自己：它在读写工作区文件、列目录、提交吗？
 * - 是 → 改用主工作目录（已有项目：`mainWorkDirLocationOfCtx(ctx)` / `mainWorkDirLocationOf(cfg, runner)`，见 src/main/controller/mainWorkDir.ts 与 src/main/git/mainWorkDir.ts）；
 * - 不是（只是 git 对象、路径字符串、话题的绑定路径、发布或项目创建的例外）→ 在这里登记或更新个数，并在理由里写清楚它做什么。
 * 改动话题绑定字段等同名代码时个数也会变：核对后更新数字即可。
 */
export type RepoPathCategory = 'main-work-dir' | 'git-objects' | 'exception-release' | 'exception-create' | 'exception-archive' | 'binding' | 'label' | 'deferred' | 'mixed'

export interface RepoPathEntry {
  /** 文件里名为 repoPath 的标识符个数 */
  count: number
  category: RepoPathCategory
  /** 这一处的用途；mixed 必须逐类写明 */
  reason: string
}

export const REPO_PATH_CATEGORIES: Record<RepoPathCategory, string> = {
  'main-work-dir': '解析 / 使用主工作目录的实现：仓库目录只作为「去哪里找主工作分支的检出」的起点，或由调用方传入目录（已有项目传主工作目录）',
  'git-objects': '只走 git 对象或仓库级管理（rev-parse / log / refs / worktree 登记），不读不写仓库目录的工作区',
  'exception-release': '例外：发布',
  'exception-create': '例外：项目创建 / 预检 / 建项目助手（项目还不存在、主工作目录还没建，只能在用户指定的仓库目录操作）',
  'exception-archive': '例外：归档前沟通的清单（docs/requirements/project-archive.md §11）——只对 Architect 提交、用户在确认框里按真实路径逐项确认的路径打包 / 清理 / 放回；仓库目录只是白名单区域之一',
  binding: '话题的绑定路径字段（相对路径字符串），与目录无关',
  label: '只作路径字符串、缓存键或提示文字，不读仓库目录的文件',
  deferred: '已知问题，另案处理',
  mixed: '一个文件里有多种用途，理由里逐条写明'
}

export const REPO_PATH_REGISTRY: Record<string, RepoPathEntry> = {
  // ---------- 主工作目录的实现 ----------
  'src/main/git/mainWorkDir.ts': { count: 2, category: 'main-work-dir', reason: '主工作目录的解析本身：读 worktree 列表找主工作分支的检出；没有 worktreeRoot 的调用方退回仓库目录' },
  'src/main/controller/mainWorkDir.ts': { count: 0, category: 'main-work-dir', reason: '控制器里按主工作分支读写文件的统一入口' },
  'src/main/controller/sessionIo.ts': { count: 5, category: 'main-work-dir', reason: '文件树 / 预览 / 文件引用的根目录都是主工作目录；repoPath 只出现在 mainWorkDirInfo 的返回值里（给界面显示、判断是不是同一个目录）' },
  'src/main/controller/workerConfig.ts': { count: 2, category: 'main-work-dir', reason: '项目设置文件的读写与提交都在主工作目录；这一处是主工作目录还没创建时读取退回仓库目录（readFromRepo 在那里只走 git show）；另一处在打开「自动发布」时看仓库目录的 scripts/release.sh（例外：发布，只读）' },
  'src/main/controller/projectIcons.ts': { count: 20, category: 'main-work-dir', reason: '已有项目的图标在主工作目录里找；repoPath 是界面传来的仓库目录，只用来与项目配置比对、以及项目还不存在时（新建项目表单）作为查找目录' },
  'src/main/project/iconFile.ts': { count: 10, category: 'main-work-dir', reason: '纯函数，目录由调用方给：已有项目传主工作目录，项目还不存在时传用户指定的仓库目录' },
  'src/main/project/settingsFile.ts': { count: 10, category: 'main-work-dir', reason: '纯函数，目录由调用方给：已有项目传主工作目录，新建项目预填（例外）传用户指定的仓库目录' },
  'src/main/skills/scanSkills.ts': { count: 10, category: 'main-work-dir', reason: '项目级 skill 在主工作目录里扫（projectDir）；repoPath 只用来匹配 Claude Code 登记的项目级插件安装，不读它的工作区' },
  'src/renderer/mainWorkDir.ts': { count: 2, category: 'main-work-dir', reason: '界面侧主工作目录缓存；fileRootOf 的 repoPath 参数只在主进程没有 mainWorkDirInfo 接口的环境（测试的假 window）里作退回值' },
  'src/renderer/fileRefLinks.ts': { count: 1, category: 'main-work-dir', reason: '文件链接的根目录取主进程给的主工作目录；这里的仓库目录只作没有该接口时的退回值' },
  'src/renderer/components/ProjectIconView.tsx': { count: 7, category: 'main-work-dir', reason: '把 slug 与仓库目录一起交给主进程：已有项目由主进程去主工作目录里找图标，界面不读文件' },
  'src/renderer/components/IconPicker.tsx': { count: 12, category: 'main-work-dir', reason: '仓库目录只是表单字段：连同 slug 交给主进程（previewIconFile / listIconCandidates / pickIconFile），已有项目由主进程去主工作目录里找' },

  // ---------- 只走 git 对象 / 仓库级管理 ----------
  'src/main/git/gitService.ts': { count: 46, category: 'git-objects', reason: 'assertRepoAndBranch / baseBranchOptions / createBranch / ensureWorktree（含 TK-65 竞态重验与并发重试；含本机看板 TK-66 清理没建完的 worktree、TK-72 清理已登记但目录缺失的残留：rev-parse --git-common-dir 定位登记目录、worktree list / ls-tree 等仓库级操作）/ resolveSessionCwd：分支与 worktree 的仓库级操作，不读不写仓库目录的工作区文件' },
  'src/main/monitor/ensureCwd.ts': { count: 1, category: 'git-objects', reason: 'Monitor 脚本的工作目录被删后重建 worktree（TK-525）：仓库目录只作 ensureWorktree 的仓库参数；目录本身由 resolveSessionCwd 给出（主工作目录会话 = 主工作目录）' },
  'src/main/git/gitStatus.ts': { count: 7, category: 'git-objects', reason: 'branchVsRemote / diffOf / 快照：rev-parse、rev-list、log（含主工作分支与发布分支的提交号解析、按提交号复用的缓存键）；另读公共 git 目录下 FETCH_HEAD 的修改时间' },
  'src/main/git/taskChanges.ts': { count: 6, category: 'git-objects', reason: '任务改动摘要：diff --numstat、rev-list、rev-parse' },
  'src/main/git/worktreeSetup.ts': { count: 3, category: 'git-objects', reason: 'ensureWorktree 的仓库参数与传给会话的环境变量字符串；钩子在各自 worktree 里执行' },
  'src/main/git/mainWorkDirSetup.ts': { count: 1, category: 'git-objects', reason: '只比较主工作目录与仓库目录的路径（是同一个就不自动初始化），不读写仓库目录' },
  'src/main/controller/mainWorkDirSetupOps.ts': { count: 1, category: 'git-objects', reason: 'ensureWorktree 的起点（按需 git worktree add 建主工作目录，只登记 worktree，不读写仓库目录工作区）' },
  'src/main/git/projectArchive.ts': { count: 30, category: 'git-objects', reason: '归档 / 恢复（子仓库检查只读主仓库的 worktree 列表）：worktree list / remove / add / prune 与保护 ref；删 worktree 时明确排除主仓库目录；未提交改动的保存与放回只在各 worktree（含主工作目录）里进行' },
  'src/main/git/subRepoRisk.ts': { count: 8, category: 'mixed', reason: '删除 worktree 前的子仓库检查（TK-665）：worktree list；只读扫描各检出目录（含仓库目录）里的子仓库提交，用来判断「删掉后别处还有」；归档清理项在仓库目录里时只读检查它涉及的子仓库（TK-675）；不写任何文件' },
  'src/main/git/archivePlan.ts': { count: 2, category: 'exception-archive', reason: '归档清单的白名单校验（§11）：仓库目录是白名单区域之一与相对路径的基准；只对清单里的路径做存在性检查（lstat / realpath）与 check-ignore / ls-files，打包、清理、放回都只针对用户在确认框里确认过的真实路径' },
  'src/main/git/projectCleanup.ts': { count: 17, category: 'git-objects', reason: '删除项目（子仓库检查只读 worktree 列表）：worktree list / remove 与删除已合入的任务分支；主仓库目录绝不触碰' },
  'src/main/git/reviewLanding.ts': { count: 0, category: 'git-objects', reason: '快进主工作分支：自己找主工作分支所在的 worktree' },
  'src/main/controller/releaseGit.ts': { count: 11, category: 'git-objects', reason: '比较分支、fetch、列分支、Git 快照、任务改动摘要：只走 git 对象；fetch 只更新远端跟踪引用' },
  'src/main/controller/contextFactory.ts': { count: 23, category: 'git-objects', reason: '全量失败归因与验证 memory 回放（TK-688）只在其中查 git 对象；合并前验证（docs/requirements/merge-checks.md §7）只读 refs 和 git 对象（merge-tree / commit-tree / ls-tree），测试在验证目录里跑，初始 memory 用 git show 从主工作分支读；landReviewedCommit / cleanupMergeBranches 与 refs/heads；全量测试（docs/requirements/merge-checks.md §6）只读 refs、提交历史和公共 git 目录，测试在自己的目录里跑、mergeDefer 取公共 git 目录；审查讨论的 diff（D-122）只读 git 对象（rev-parse / diff-tree / cat-file），不读工作区；小改动直改（D-122）切分支、查提交和快进都走 refs / git 对象，检查在检出改动分支的 worktree 里跑；app 自动合并（TK-557）查提交、切临时分支和快进走 refs / git 对象，合并与检查在合并目录里做，搬它时从仓库目录执行 git worktree move / repair / list，只改登记；父任务目录（docs/requirements/subtasks.md §6）从仓库目录执行 git worktree add / remove 和停靠分支的增删，删除前的子仓库检查只读 worktree 列表，不读写仓库目录的工作区；父任务（docs/requirements/subtasks.md）比较分支、列改动统计只走 refs / git 对象；调研助手（docs/requirements/readonly-agents.md）里一处是其他项目的目录字符串，只用来从共用日志里去掉提到它们的行；另有两处只是 setupEnv 的环境变量字符串；一处删 Monitor 原 worktree（TK-660，仓库级 worktree 登记操作）；一处是自动发布（TK-686）看项目的 scripts/release.sh 能不能用（例外：发布，只读这个脚本）' },
  'src/main/monitor/scriptRequest.ts': { count: 1, category: 'label', reason: '监视脚本的 FLAGSHIP_REPO 环境变量字符串' },
  'src/main/controller/restoreDiagnostics.ts': { count: 5, category: 'git-objects', reason: '恢复现场诊断：只读 <仓库目录>/.git 下的锁文件（git 目录元数据）' },
  'src/main/project/subRepoService.ts': { count: 1, category: 'git-objects', reason: '多仓库项目的合入核对（TK-666）：主工作目录里没有某个子仓库时，到仓库目录里找它，只读 git 引用（rev-parse / merge-base），不读工作区文件' },
  'src/main/controller/patrol.ts': { count: 1, category: 'git-objects', reason: '主工作目录还没创建时只剩根仓库的 git 对象检查（log / rev-parse / merge-base / cat-file）；子仓库到主工作目录里找' },
  'src/main/session/sessionManager.ts': { count: 2, category: 'git-objects', reason: 'ensureWorktree 以仓库目录为仓库参数（worktree add，仓库级操作）；cwd = repo 是用户给会话自己配的工作目录（TK-49 之后默认已是主工作目录），对它只做信任检查，Flagship 不替会话读写那里的文件' },

  // ---------- 例外：发布 ----------
  'src/main/fullTest/autoRelease.ts': { count: 2, category: 'exception-release', reason: '发布方式判定（TK-686）：读仓库目录的 scripts/release.sh（发布脚本就在仓库目录里执行），只读' },
  'src/main/update/release.ts': { count: 24, category: 'exception-release', reason: '发布：在仓库目录跑 scripts/release.sh（发布脚本自己管理 main / develop 的快进）；待发布统计与版本读取只走 git 对象；releaseCommit（TK-686，自动发布指定提交）同样在仓库目录跑脚本、只走 git 对象统计；verifyCommit（TK-692）在仓库目录跑 release.sh --dry-run 核对要发布的提交，不改任何引用；TK-696 读仓库目录的 release.sh 看它声明支持什么，并在仓库目录跑 release.sh --catch-up 补推落后远端' },

  // ---------- 例外：项目创建 / 预检 / 建项目助手 ----------
  'src/main/project/preflight.ts': {
    count: 24,
    category: 'mixed',
    reason:
      '预检与补全（本机看板 TK-50）。exception-create：全新仓库的 git init -b <主工作分支>、空的初始提交、仓库还没有任何提交时的初始提交，在仓库目录（主工作目录还没建）；仓库目录检出主工作分支时补全也在仓库目录。' +
      'main-work-dir：仓库目录检出的是别的分支时，补全 .gitignore / CLAUDE.md 在主工作目录（主工作分支的 worktree，没有就从主工作分支建）里写文件、提交，仓库目录只用来解析主工作目录。' +
      'git-objects：各项检查（有没有提交、分支列表、当前分支）与建分支只走 git 对象'
  },
  'src/main/project/createProject.ts': { count: 8, category: 'exception-create', reason: '建项目：校验仓库与分支、信任检查、建主工作分支、建 worktree' },
  'src/main/project/setupAssistant.ts': { count: 38, category: 'exception-create', reason: '建项目助手：s.repoPath 是助手当前选中的仓库（项目还不存在）；git_* 工具在它上面只走 git 对象' },
  'src/main/project/trustTerminal.ts': { count: 0, category: 'exception-create', reason: '在用户指定的仓库目录开终端跑 claude 接受信任' },
  'src/main/mcp/setupTools.ts': { count: 1, category: 'exception-create', reason: '建项目助手的工具参数' },
  'src/main/mcp/agentTools.ts': { count: 1, category: 'exception-create', reason: '建项目助手的工具参数' },
  'src/main/agentControl/miscTools.ts': { count: 5, category: 'exception-create', reason: '建项目助手的工具入参与它展示的仓库路径' },
  'src/main/controller/projectLifecycle.ts': { count: 35, category: 'mixed', reason: '例外（项目创建 / 预检 / 建项目助手）：创建前扫描子仓库、核对手工添加的、联网查工作分支（TK-711）6 处；preflightDeps、runPreflight / applyFixes、readRepoProjectSettings（新建项目预填）、setupRepoCheck / setupRepoTrust、建项目配置；collectRestoreScene 传入仓库目录只为了读 .git 下的锁文件（git 对象级）；archivePlanScope 里 4 处是路径字符串（白名单范围与 Claude Code 会话记录目录的键），见 archivePlan.ts' },
  'src/main/appController.ts': { count: 10, category: 'mixed', reason: '例外（建项目助手的依赖接线：checkRepo / checkTrust / readRepoSettings / onStarted）；commitOf 只走 git 对象；正在创建的项目初始化前补建子仓库（TK-712）1 处：到仓库目录里找子仓库的本体，只读引用、登记 worktree' },
  'src/renderer/components/NewProject.tsx': { count: 3, category: 'exception-create', reason: '新建项目表单' },
  'src/renderer/components/NewProjectForm.tsx': { count: 15, category: 'exception-create', reason: '新建项目表单：子仓库与工作分支检查 2 处；仓库路径字段（原文解析后传给表单值）、预检、读仓库里的设置文件预填、选发布分支（git for-each-ref）' },
  'src/renderer/components/RepoBranchPanel.tsx': { count: 4, category: 'exception-create', reason: '新建项目：把仓库目录传给手工添加子仓库的核对' },
  'src/renderer/useRepoBranches.ts': { count: 14, category: 'exception-create', reason: '新建项目：扫描仓库目录里的子仓库、逐个查工作分支；仓库目录变了就清掉上一个的结果' },
  'src/renderer/components/SubRepoFields.tsx': { count: 3, category: 'mixed', reason: '手工添加子仓库的核对：子仓库的本体在仓库目录里，扫描和添加都以它为准（D-169）；只读 git 信息' },
  'src/renderer/components/SubReposEditor.tsx': { count: 2, category: 'label', reason: '把项目的仓库目录传给手工添加子仓库的核对' },
  'src/main/project/mainBranchSetup.ts': { count: 3, category: 'exception-create', reason: '创建项目时主工作分支的远端检查；建分支或快进主工作分支（快进在检出它的目录里 merge --ff-only，有改动时不动）' },
  'src/main/project/subRepoRegistry.ts': { count: 1, category: 'git-objects', reason: '子仓库列表以仓库目录为准（D-169）：只列目录找 .git，不读写主仓库的工作区文件；子仓库的本体在仓库目录里，只建分支或快进' },
  'src/main/checkSetup/checkSetupService.ts': { count: 1, category: 'git-objects', reason: '试跑检查命令（TK-723）：只读主工作分支的提交号，命令在单独的试跑目录里运行' },
  'src/main/project/branchPush.ts': { count: 3, category: 'git-objects', reason: '合入后推送工作分支（D-169）：查发布锁所在的 git 目录，查远端、fetch 和 push 都是仓库级操作，不读写工作区文件' },
  'src/renderer/components/PreflightPanel.tsx': { count: 2, category: 'exception-create', reason: '新建项目预检' },
  'src/renderer/components/SetupAssistant.tsx': { count: 15, category: 'exception-create', reason: '建项目助手' },
  'src/renderer/components/SetupTrustCard.tsx': { count: 4, category: 'exception-create', reason: '新建项目：去信任卡片' },
  'src/renderer/components/TrustTerminal.tsx': { count: 4, category: 'exception-create', reason: '新建项目：在仓库目录开终端跑 claude 接受信任' },
  'src/renderer/newProjectLogic.ts': { count: 9, category: 'exception-create', reason: '新建项目表单的取值与校验' },
  'src/renderer/repoSettingsPrefill.ts': { count: 8, category: 'exception-create', reason: '新建项目：读仓库里设置文件的预填键' },
  'src/renderer/components/ReleaseBranchSelect.tsx': { count: 5, category: 'exception-create', reason: '新建项目 / 项目设置里选发布分支：列分支（git for-each-ref，只走 git 对象）' },

  // ---------- 话题的绑定路径字段（相对路径，与目录无关） ----------
  'src/main/discussionRepo/repoDocService.ts': { count: 28, category: 'mixed', reason: '话题的绑定路径字段（d.repoPath / doc.repoPath，约 26 处）；另有 refSignature 用 cfg().repoPath 取公共 git 目录（只走 git 对象）' },
  'src/main/discussionRepo/artifactMigration.ts': { count: 0, category: 'binding', reason: 'Artifact 迁移在主工作目录进行' },
  'src/main/controller/userInput.ts': { count: 3, category: 'binding', reason: '@ 文件消息首行里的绑定路径；直接送达时补回该标记' },
  'src/main/mcp/tools.ts': { count: 19, category: 'binding', reason: 'discussion_create / discussion_bind 的 repoPath 参数（绑定路径）与相关文案' },
  'src/main/review/mergeReviewEvidence.ts': { count: 2, category: 'binding', reason: '审查依据：话题的绑定路径（d.repoPath，需求文档的相对路径），内容按改动前的提交用 git show 读' },
  'src/main/search/searchDocs.ts': { count: 1, category: 'binding', reason: '搜索索引：绑定路径' },
  'src/main/search/searchIndex.ts': { count: 1, category: 'binding', reason: '搜索索引：绑定路径' },
  'src/renderer/components/FileDetail.tsx': { count: 1, category: 'binding', reason: '文件预览找绑定了该文件的话题' },
  'src/renderer/components/HtmlTopic.tsx': { count: 2, category: 'binding', reason: '文本正文标题里显示绑定路径，按扩展名判断代码语言与是否按 CSV 表格显示，并用它区分 CSV 的过滤排序条件属于哪个文件' },
  'src/renderer/components/RepoDocViews.tsx': { count: 10, category: 'binding', reason: '绑定 / 改路径 / 解除绑定的界面' },
  'src/renderer/components/TopicVersionViews.tsx': { count: 1, category: 'binding', reason: '文本正文旧版本按绑定路径的扩展名判断代码语言' },
  'src/renderer/fileTreeLogic.ts': { count: 4, category: 'binding', reason: '文件树里绑定话题的标记与定位' },
  'src/renderer/refLinks.ts': { count: 2, category: 'binding', reason: '绑定路径 → 话题的引用映射' },
  'src/renderer/repoDocLogic.ts': { count: 0, category: 'binding', reason: '绑定状态标记' },
  'src/renderer/discussionArchive.ts': { count: 0, category: 'binding', reason: '绑定状态' },

  // ---------- 只作路径字符串 / 提示 ----------
  'src/main/cost/costService.ts': { count: 9, category: 'label', reason: '推算会话 cwd 找 transcript、登记建项目助手会话：路径字符串，不读仓库目录的文件' },
  'src/main/controller/memoryOps.ts': { count: 2, category: 'label', reason: '仓库目录只用来推算 ~/.claude/projects/<键>/memory 的键，以及会话没有 cwd 时作为 rev-parse 的执行目录' },
  'src/renderer/components/FileTreeTab.tsx': { count: 6, category: 'mixed', reason: '文件页目录提示里显示的仓库目录（info.repoPath，用来判断与主工作目录是否相同，2 处）；其余 4 处是绑定话题的标记（绑定路径字段）' },

  // ---------- 自动更新：脚本从主工作目录读，其余只走 git 对象 ----------
  'src/main/update/selfUpdate.ts': { count: 17, category: 'mixed', reason: '更新脚本（install-local.sh / update-watchdog.sh）从主工作目录读并以它为 cwd（updateScriptDir，本机看板 TK-48，缺省不读仓库目录的工作区）；其余只走 git 对象：checkForUpdate 的 rev-parse / rev-list、验证标记所在的公共 git 目录、监听 <仓库目录>/.git/refs' },

  // ---------- IPC 与 preload：只转发参数 ----------
  'src/main/ipc.ts': { count: 19, category: 'mixed', reason: '参数校验与转发：创建前的子仓库扫描 / 核对 / 工作分支检查（例外）4 处；新建项目 / 建项目助手 / 信任终端（例外）4 处；图标接口把界面给的仓库目录与 slug 交给 ProjectIconService（已有项目用主工作目录）约 8 处；sendToFiles / discussionBind 的绑定路径校验 2 处；listSkills 把仓库目录传给 scanSkills 匹配项目级插件安装 1 处' },
  'src/preload/index.ts': { count: 16, category: 'mixed', reason: '只转发参数：创建前扫描子仓库、新建项目 / 建项目助手 / 信任终端 / 读仓库设置 / 列分支（例外或 git 对象）与图标接口的仓库目录' },
  'src/renderer/components/ProjectSettings.tsx': { count: 4, category: 'mixed', reason: 'IconPicker 与 ReleaseBranchSelect 的 repoPath 属性：项目设置页里把项目的仓库目录连同 slug 交给主进程（已有项目用主工作目录）；ReleaseBranchSelect 列分支只走 git 对象' }
}
