# Flagship 名词表

文档、界面、提示词、日志、代码注释和测试名里，提到下面这些概念时，一律用表里的**中文名**；英文内容用**英文名**。

- **别名**：代码里用的简写。变量名、函数名、类型名、文件名可以用英文名，也可以用别名，两个都对不上的就改。同一个名字按代码习惯变大小写和单复数。
- **不要用的叫法**：同一个概念的其他说法，检查时替换掉。
- 别名一栏空着的，直接用英文名。
- 标「待实现」的，是多仓库项目新设计（D-169）里的、还没做的。
- 新增概念时，先在这里加一行，再写进别处。

## 1. 目录

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **仓库目录** | Repository Directory | `repoPath`、`repoDir` | 建项目时选的目录，主仓库的本体，归用户使用 | 仓库根目录（指整个目录时） |
| **主工作目录** | Main Working Directory | `mainWorkDir` | 检出主工作分支的目录，代表已合并的最新结果；只有 app 更新 | 集成目录、集成 worktree |
| **会话目录** | Session Directory | `sessionDir` | 每个要改代码的会话（Architect、worker）各一个 | worker 目录、任务目录 |
| **合并目录** | Merge Directory | `mergeDir` | 试合并、跑检查的目录 | reviewer 目录（指 app 用的目录时） |
| **全量测试目录** | Full Test Directory | `fullTestDir` | 检出主工作分支的一个提交，跑全量测试 | 压力段目录 |
| **验证目录** | Verify Directory | `verifyDir` | 跑合并前验证所选测试的目录 | |
| **父任务目录** | Parent Task Directory | `parentDir` | 同步父任务分支、跑检查的目录；父任务结束后删除 | 主任务目录 |
| **数据目录** | Data Directory | `dataDir` | app 存任务、话题、设置、日志的地方，不进 git | |
| **项目数据目录** | Project Data Directory | `projectDir` | 数据目录里属于一个项目的那一份 | 项目目录 |
| **临时目录** | Temporary Directory | `tmpDir` | 一次性中间文件，用完就删 | |

「worktree」是 git 的机制，不是某一个目录的名字。说的是哪个目录，就写上面的名称；只有讲 git 操作时才写 worktree。

## 2. 仓库

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **主仓库** | Main Repository | `mainRepo` | 项目对应的那个 git 仓库 | 外层仓库、主仓 |
| **子仓库** | Sub-repository | `subRepo` | 放在主仓库目录里的其他独立 git 仓库；不包括 submodule | 子仓、嵌套仓库 |
| **多仓库项目** | Multi-repo Project | `multiRepo` | 带有子仓库的项目 | |
| **子仓库的本体** | Sub-repository Source | `subRepoSource` | 存放分支和提交的那一份，一般在仓库目录里；其他目录里的是从它建出的 worktree | 共用的仓库 |
| **独立克隆** | Standalone Clone | | 有自己的一套分支和提交、不和本体共用的一份 | |

## 3. 分支

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **主工作分支** | Main Working Branch | `mainBranch` | 主仓库里，所有任务最终合并进去的分支 | 集成分支、主线、主分支 |
| **工作分支** | Working Branch | `workBranch` | 统称：主仓库的主工作分支，和各子仓库里与它同名的分支 | |
| **任务分支** | Task Branch | | 做一个任务用的分支 `task/TK-n-…`；改到子仓库时，子仓库里也用同名分支 | 工作分支（指任务的分支时） |
| **父任务分支** | Parent Task Branch | `parentBranch` | 父任务自己的分支，子任务合入它 | 主任务分支 |
| **直改分支** | Quick Change Branch | `quickBranch` | 小改动直改用的分支 `quick/D-n-…` | |
| **合并临时分支** | Temporary Merge Branch | `mergeBranch` | 试合并时建、用完删除的分支 `review/TK-n-…` | 审查分支、临时分支（没说明是哪种时） |
| **发布分支** | Release Branch | | 项目设置里填的、发布到的长期分支，如 `main` | |
| **发布临时分支** | Temporary Release Branch | `releaseTempBranch` | 发布脚本建的 `release/v<版本>`，发布完不再使用 | 发布分支（指 `release/v…` 时） |
| **远端默认分支** | Remote Default Branch | `defaultBranch` | 远端仓库设定的默认分支 | |
| **起点** | Start Point | | 子仓库的任务从哪个提交开始：有工作分支就是它，没有就是远端默认分支 | 基线（指这个意思时） |

## 4. 角色和会话

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **会话** | Session | | 一个运行中的 Claude Code | |
| **Architect** | Architect | | 讨论需求、做设计、拆任务的会话 | architect（在正文里）、Lead、主脑 |
| **worker** | Worker | | 实现任务的会话 | 执行者（作名称时）、工位 |
| **reviewer** | Reviewer | | 没打开「app 自动合并」、也没有子仓库时，负责合并的会话 | 审查者 |
| **Monitor** | Monitor | | 分析监视脚本输出的会话 | 监视器、监视会话 |
| **调研助手** | Research Assistant | `research` | 回答只读问题的一次性会话 | 调研助理、只读临时 agent |
| **合并审查** | Merge Review | | app 合并前，核对改动有没有违背用户决定的一次性会话 | 一次性审查、评审 |
| **验证 agent** | Verify Agent | `verify` | 按改动选择要跑哪些测试的一次性会话 | |
| **显示名** | Display Name | | 会话给用户看的名字，可以改 | |
| **编号** | Number | `no`、`id` | 不会变的代号，如 `W-n`、`TK-n`、`D-n` | |
| **档位** | Tier | | worker 的能力：H / M / L | |
| **运行模式** | Run Mode | | 决定各档位能做哪些级别的任务 | |
| **休眠** | Dormant | | 会话空闲后被回收，需要时自动唤醒 | |

## 5. 任务

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **任务** | Task | | 一件具体的工作（`TK-n`） | |
| **父任务** | Parent Task | `parent` | 带着几个子任务、一起上线的任务 | 主任务 |
| **子任务** | Subtask | `child` | 属于某个父任务的任务 | |
| **难度级别** | Level | | 任务有多难，1 最难、5 最简单；可简称「级别」 | 复杂度 |
| **优先级** | Priority | | P0 最急，P2 不急 | |
| **派单** | Dispatch | | app 把任务交给一个 worker | 派发、调度 |
| **接受任务** | Accept Task | `claim` | worker 确认开始做派给它的任务 | 认领 |
| **挂起** | Block | `blocked` | 让任务等某件事，状态显示「等待中」 | 阻塞 |
| **暂停** | Postpone | `notBefore` | 让任务等到某个时间再派单 | |
| **释放** | Release Task | | 放下手上的任务，回到「待派单」 | |
| **打回** | Reject | | 合并没通过，退回去改 | 驳回 |
| **进展记录** | Progress Log | `note` | 任务上按时间追加的记录 | |
| **留言** | Comment | | 用户和会话在任务上的对话 | |
| **路线图** | Roadmap | | 全部阶段的列表 | Roadmap（在中文里） |
| **阶段** | Phase | | 一批任务的里程碑（`P-n`） | 里程碑（作名称时） |
| **计划任务** | Scheduled Task | `scheduler` | 按时间自动触发的任务（`S-n`） | 定时任务、scheduler（在中文里） |

任务状态的显示文字：待派单、等待中、执行中、待合并、已打回、已合并（设了发布分支时是「待发布」）、已完成、已取消。

## 6. 合并和发布

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **合并** | Merge | | 从请求合并到合入的**整个过程** | |
| **请求合并** | Request Merge | `mergeRequest` | worker 做完后提出 | 提交合并、提审 |
| **试合并** | Trial Merge | | 在合并目录里先合到一起，还不动工作分支 | 预合并 |
| **合并检查** | Merge Checks | | 试合并之后跑的检查命令 | 合并前检查、轻量段 |
| **合并前验证** | Pre-merge Verification | `verify` | 排队合并之前，先跑验证 agent 选的测试 | |
| **合入** | Land | | 检查通过后，改动**正式进入工作分支** | 合并（只指这一步时） |
| **快进** | Fast-forward | `ff` | 分支直接前进到新提交，不产生新提交 | |
| **全量测试** | Full Test | | 每晚、阶段完成前或手动跑的全部测试 | 压力段、压力测试（指它时） |
| **小改动直改** | Quick Change | | Architect 直接改小东西，用户审查后合入；可简称「直改」 | |
| **发布** | Release | | 把主工作分支的内容发到发布分支，并打版本号 | 上线（指它时） |

## 7. 话题和界面

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **话题** | Discussion | | 就一个问题的往来（`D-n`），分四类：文档、确认、讨论、审查 | 讨论（作总称时）、议题 |
| **讨论** | Discussion | | 话题的一类：需要来回商量的。也可以当动词用，如「在话题里讨论」 | |
| **正文** | Topic | | 话题的第一条，始终是最新方案 | 主题、问题陈述 |
| **提问评论** | Question Comment | `question` | 话题里带表单、等用户回答的一条 | |
| **讨论记录** | Discussion Log | | 正文下面按时间排列的回复 | |
| **定论** | Settle | | 话题有了结论 | |
| **审查话题** | Review Discussion | `review` | 用户审查直改用的话题 | 审查讨论 |
| **跨项目消息** | Cross-project Thread | `thread` | 两个项目的 Architect 之间的提问或请求，以及对它的回复（`X-n`） | 跨项目话题 |
| **主入口** | Main Entry | | 用户对团队说话的地方，包括输入框和主时间线 | |
| **主时间线** | Main Timeline | `timeline` | 主入口里按时间排列的消息和事件 | |
| **左栏** | Left Sidebar | `sidebar` | 项目和会话的列表 | |
| **右栏** | Right Sidebar | `rightPanel` | 任务、话题、文件等的列表 | |
| **详情面板** | Detail Panel | `detail` | 点开一项后显示的详情 | |
| **归档** | Archive | | 收起不再活跃的话题或项目 | |

「话题」「正文」只改中文说法，英文名和变量名（`discussion`、`topic`）不变。任务的「正文」指任务的说明部分，前面写明是任务还是话题就不会混。

## 8. 资源和配置

| 中文名 | 英文名 | 别名 | 是什么 | 不要用的叫法 |
|---|---|---|---|---|
| **独占** | Exclusive Use | `exclusive` | 一段时间内只让某些任务用这台电脑（`XR-n`） | |
| **互斥资源** | Mutex Resource | `mutex` | 同一时间只能给一个任务用的东西（`MX-n`） | |
| **条件资源** | Condition Resource | `condition` | 可用时才派单的外部条件，如 VPN（`CD-n`） | |
| **初始化脚本** | Setup Script | `setup` | 建好目录后运行、安装依赖的脚本 | bootstrap 脚本 |
| **附加提示词** | Extra Prompt | | 项目给各角色加的说明 | |
| **memory** | Memory | | 每个会话长期记住的规则 | 记忆 |
| **模型 Profile** | Model Profile | `profile` | 一套命名的模型配置 | |
| **模型槽位** | Model Slot | `profileSlot` | Profile 里给某类会话用的位置 | |

## 9. 已改名的变量名（查旧提交用）

TK-718 改过的名字。左边是旧名，右边是现在的名字；文件名同样改过（如 `git/integrationDir.ts` → `git/mainWorkDir.ts`）。

| 旧名 | 现在 | 说明 |
|---|---|---|
| `integrationDir`、`integrationLocation`、`integrationSetup`、`integrationDirty` 等 | `mainWorkDir…` | 「集成目录」已改名为主工作目录 |
| `mainTasks`、`MainTaskInfo`、`assertMainTaskSetter`、`mainStepOf`、`planMainReconcile`、`MainTaskLine`、`mainTag` 等 | `parentTask…`、`parentStepOf`、`planParentReconcile`、`ParentTaskStatusLine`、`parentTag` | 「主任务」已改名为父任务 |
| `reviewBranchName`、`cleanupReviewBranches`、`taskOfReviewBranch`、`dropReviewBranch` 等 | `mergeBranch…` | 指合并临时分支，和「审查」无关 |
| `QuestionVersion`、`questionRevisions`、`questionHistory`、`questionEditedText`、`editQuestion`、解析结果的 `question` 字段等 | `TopicVersion`、`topic…` | 正文原来叫「问题陈述」；指提问评论的 `question` 不改 |
| `decisionReview`、`decisionDiff`、`decisionEvidence`、`decisionVerdict` 等 | `mergeReview…` | 都属于合并审查 |
| `sharedRepo` | `subRepoSource` | |
| `nestedRisk`、`findNestedRepos`、`NestedRepoStatus`、状态里的 `nested` 字段等 | `subRepoRisk`、`findSubRepos`、`SubRepoStatus`、`subRepos` | |

下面这些旧写法还在，是因为会写进磁盘，属于固定标识：

| 名字 | 写在哪里 |
|---|---|
| 话题的 `questionVersion` 字段（DSH 插件接口同名） | 话题数据文件 |
| `app-merge.json` 里的 `reviewBranch`、`shared`（读写它们的代码里，同名变量也保留） | 合并进度文件 |
| 归档清单的 `discardedNested` 字段 | 归档清单 |
| 任务的 `main` 字段（父任务信息） | 任务数据文件 |
| 事件的 `integration_setup`、通知键 `integration-setup`、记录文件 `integration-setup.json` | 时间线、通知、数据目录 |

## 10. 不改的固定标识

下面这些已经存在用户的配置、数据、磁盘或脚本里，改了会让已有项目出错，**保持原样**。代码里读写它们的地方加注释，写明对应哪个名词。

| 固定标识 | 对应的名词 |
|---|---|
| 配置值 `cwd: 'integration'`、目录 `<worktreeRoot>/integration`、环境变量 `FLAGSHIP_INTEGRATION` 和 `FLAGSHIP_INTEGRATION_DIR`、文件 `integration-setup.json` | 主工作目录 |
| 分支前缀 `review/` | 合并临时分支 |
| 任务状态值 `todo`、`blocked` 等，配置字段 `mainBranch`、`mergeChecks` 等 | 见各表 |
| 工具名 `task_claim`、`scheduler_create`、`discussion_update_topic` 等 | 见各表 |
| 数据文件里的分隔标题 `## 讨论记录` | 讨论记录 |
| 只用来读取旧数据的 `stress…` | 全量测试的前身，已取消 |

## 和现有名称表的关系

- 本文是唯一的名词表。`overview.md` §3.2.8 的目录名称表移到这里，原处留链接；目录的用途细节仍留在各自的文档里。
- 界面的悬停解释在 `src/shared/glossary.ts`，名称要和本文一致，由测试核对。

## 怎么统一

| 顺序 | 内容 |
|---|---|
| 1 | 本文入库，之后新写的文档和代码按它来。「话题」「正文」例外：统一之前，新写的界面文字和提示词仍跟着现有的叫法，免得同一个界面里两种说法 |
| 2 | 等多仓库项目的改造（TK-710）合回后，统一文字：文档、界面、提示词、日志、注释、测试名 |
| 3 | 接着改变量名和文件名，只改名、不改行为 |

历史记录（已有的话题、任务、提交说明、发布说明）不改。

## 结论

用户 2026-12-31 确认本表。「讨论」改名为「话题」，「主题」改名为「正文」，「跨项目话题」改名为「跨项目消息」，只改中文说法。变量名可以用英文名或别名，都对不上的改掉；固定标识不改。TK-710 合回后再统一全部文档和代码。
