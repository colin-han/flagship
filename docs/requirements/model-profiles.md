# 模型 Profile（快速切换多会话模型）

> 来源：用户 2026-11-22 需求；设计确认讨论 D-51（4 项确认 + 2 条补充）；2026-11-22 用户补充：每个槽位的模型还应能指定使用哪个 modelProvider。本文档是实现任务的唯一依据。

## 目标

为项目提供一组命名 Profile，一次切换多个 agent 会话使用的模型；单个会话可以选择**跟随 Profile 自动切换**，也可以**写死某个模型**不受切换影响。

## 槽位（slot）

固定 6 个，与角色对应（D-51 q1 选 A）：

| 槽位 | 对应角色 |
|---|---|
| `plan` | architect |
| `triage` | triage、task-manager |
| `reviewer` | reviewer |
| `worker-high` | H 档 worker（可做级别随运行模式变化，见 dispatch.md「运行模式」） |
| `worker-middle` | M 档 worker（同上） |
| `worker-low` | L 档 worker（同上） |

**不新增 Monitor 专用槽位**（D-51 q4 补充）：Monitor 会话从上述 6 个槽位中选择绑定（一般为 `triage` 或 `plan`），或写死模型。

## Profile

- **全局定义**，所有项目共享（D-51 q2 选 A）：存于 app 全局设置（`settings.json`，模型名非敏感，不入密钥库）。
- 结构：`modelProfiles: Record<string, Record<Slot, ModelSlotSpec>>`——profile 名（如 `性能组` / `性价比组`）→ 6 个槽位各自的规格：

  ```ts
  interface ModelSlotSpec {
    /** 模型 id：别名（如 opus）或完整 id（如 glm-5.3-flash） */
    model: string
    /** 该槽位使用的 modelProvider（环境变量组名），必填（用户 2026-11-23 补充：绑定槽位的会话不再自选 provider；新建默认 claude-official） */
    modelProvider: string
    /** 槽位的 context 上限（TK-59 / D-9）：省略 = 缺省 400k；0 = 不限；其余为 100k–1M 的整数 token 数（见下文「槽位的 context 上限」） */
    contextLimit?: number
  }
  ```

- 支持增、删、改、复制组；每组 6 个槽位全部必填（`model` 与 `modelProvider` 都必填）。

## 项目引用

- `ProjectConfig.modelProfile?: string`：引用全局 profile 名；缺省 = 不使用（所有会话按各自配置运行，即现状）。
- 引用的 profile 被删除时：项目回退为"不使用"，界面提示。

## 会话配置

`SessionConfig` 新增：

```ts
/** 绑定的 profile 槽位；设置后实际模型跟随项目引用的 profile 切换，写死的 model / modelProvider 字段保留但被忽略，仅在切回「写死模型」时作为表单初始值 */
profileSlot?: 'plan' | 'triage' | 'reviewer' | 'worker-high' | 'worker-middle' | 'worker-low'
```

- **绑定槽位**：实际模型与 modelProvider 都按槽位解析——模型 = 槽位的 `model`；modelProvider = 槽位的 `modelProvider`（必填，**不再沿用会话自身的 modelProvider**，用户 2026-11-23 补充）。worker 的档位（tier）由槽位直接决定（`worker-high` → H，`worker-middle` → M，`worker-low` → L），不再按模型推断。
- **写死模型**（不设 `profileSlot`）：用现有 `model` / `modelProvider` 字段，完全不受 profile 影响（现状行为）。
- Monitor 会话同样支持两种模式（见上）。
- 槽位解析出的模型别名仍按解析出的 modelProvider 的 `ANTHROPIC_DEFAULT_*_MODEL` 映射——即**绑定槽位的会话，模型与 provider 都由槽位决定**（用户 2026-11-22 / 2026-11-23 补充）。

## 解析与回退

```
profileSlot 解析成功（项目引用的 profile 存在 且 槽位有模型 且 槽位的 modelProvider 存在）
  → 有效模型 = profile[slot].model；有效 modelProvider = profile[slot].modelProvider
否则（无法解析）
  → 有效模型 = app「默认模型」（settings.defaultModel，缺省 sonnet）；有效 modelProvider = claude-official
```

- **不再回退到会话自带的 model / modelProvider**（用户 2026-11-23 补充：绑定槽位时这些字段对用户隐藏）。
- 无法解析（项目未引用 profile / 引用的 profile 不存在 / 槽位缺模型 / 槽位引用的 provider 已删除）时：会话表单显示黄色提示（写明回退到「默认模型 + claude-official」，并带「去项目设置引用 Profile」入口）；运行时写时间线日志；左栏会话行显示 ⚠，悬停说明回退结果。
- **context 上限随槽位解析**（TK-59）：槽位解析成功时带出该槽位的 `contextLimit`（省略 = 缺省 400k，0 = 不限）；回退的会话不带槽位上限（按不限处理，只看会话自己的设置）。有效上限的完整规则见下文「槽位的 context 上限」。

## 切换生效（D-51 q3 选 A + 补充）

- profile 内容（模型或 modelProvider）或项目引用变更**即时保存**。
- **新拉起的会话**直接用新的模型与 modelProvider。
- **运行中的会话**沿用现有单会话改模型/改 modelProvider 的机制：界面提示"配置已变更"，**当前执行中的任务完成后自动应用新配置并重启**，不提供手动一键重启按钮。
- 写死模型的会话不受任何影响。

## 槽位的 context 上限（TK-59 / D-9）

触发自动压缩的 context 上限（环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，会话启动时注入）设在 **Model Profile 的槽位**上（用户 2026-12-19 选定），每个槽位一个，跟着 Profile 切换；**缺省 400k**。旧的 settings.json 不用迁移。

- **数据**：`ModelSlotSpec.contextLimit`——省略 = 缺省 400k（`DEFAULT_SLOT_CONTEXT_LIMIT`）；`0` = 不限；其余为 100k–1M 的整数 token 数。
- **有效上限**（共享函数 `effectiveContextLimit`，`src/shared/contextLimit.ts`）：
  - 绑定槽位的会话：会话自己设了 `contextLimit`（正数）→ 用会话的；否则用槽位的（缺省 400k，`0` = 不限）。
  - 写死模型的会话：会话没设 = 不限（同现状）。
  - 结果再与模型窗口取小（窗口按现有的 `resolveContextLimit` 推断）；被截断时给出截断前的值，供界面显示。
  - 函数同时给出**来源**（`session` 会话设置 / `slot` 槽位 / `none` 不限）。
- **生效时机**：会话启动时注入，重启会话后生效；改了槽位上限后，引用该 Profile 且该槽位上限变了的会话按「切换生效」同一规则标记需重启（`resolveSessionRuntime` 与智能 Profile 网络切换的比较都把 `contextLimit` 算进去）。
- **保存校验**：保存 Profile 时每个槽位的上限不超过该槽位模型的窗口（按该槽位 provider 解析后的模型算），超了报「槽位 X 的 context 上限超过模型窗口」；运行时模型窗口推断变小**不**让会话启动失败，只把实际上限截到窗口。
- **占用监控**：左栏占用百分比、「已自动压缩」事件都用有效上限（上限来源多一个 `slot`）。
- **MCP**：`flagship_model_list` 的槽位带 `contextLimit`（省略显示缺省 400k）；`flagship_session_config_get` 显示有效上限、来源与截断前的值；`flagship_session_update` / `flagship_worker_add` 的 `contextLimit`：不传 = 跟随槽位，传 `null` = 清除会话设置回到跟随槽位。

## 界面

1. **设置页——模型 Profile 管理**：组列表；新建 / 编辑 / 删除 / 复制组；每组 6 个槽位各两个选择器——**模型**（复用现有模型选择组件：预设别名 + 自定义 id，自定义 id 记入"用过的自定义模型"）与 **Model Provider**（必填，下拉列出全局 Model Provider，无空选项；新建 Profile 的槽位默认 `claude-official`）；另有每个槽位的 **context 上限**选择器（不限 / 200k / 400k / 600k / 自定义，缺省 400k，TK-59；提示「触达时自动压缩；不超过该槽位模型的窗口；改后相关会话需重启」，界面由 TK-60 实现）。
2. **项目设置 / 新建项目表单**：项目设置里选择引用的 profile（可空 = 不使用）。**新建项目（TK-298）**：表单不再逐个选会话模型，只有一个**必选**的模型 Profile 下拉（默认 `Claude Official`，不存在则第一个；一个 Profile 都没有时提示先去设置页创建并禁用「创建」）；新项目的会话全部绑定槽位（architect → plan，triage / task-manager → triage，reviewer → reviewer，worker-1 → worker-high，worker-2 / 3 → worker-middle，worker-4 → worker-low），显示名自动为 W-H-1 / W-M-1 / W-M-2 / W-L-1；写死的 model / modelProvider 保持默认值，只作槽位无法解析时的回退，界面不展示。想单独改某个会话的模型，建好后到会话设置里改。
3. **会话表单（新建 / 编辑，含 Monitor）**：模型配置二选一——「跟随 Profile 槽位」（下拉 6 槽位）或「写死模型」。**选「跟随 Profile 槽位」时只显示槽位选择，隐藏模型、自定义模型和 Model Provider；选「写死模型」时才显示模型和 Model Provider**（用户 2026-11-23 补充）。context 上限两种方式都保留；绑定槽位的会话多了「跟随槽位（当前 400k）」选项（不传 = 跟随槽位，传 null = 清除会话设置回到跟随槽位，TK-59；界面由 TK-61 实现）。绑定 worker 槽位时显示对应档位标签（如 worker-high = H 档）。

4. **左栏占用悬停**：配置了有效上限（会话 / 槽位）的会话写明上限值与来源，如「上限 400k（槽位 worker-high）」「上限 200k（槽位 worker-low 设 400k，模型窗口 200k）」「上限 400k（会话设置）」（TK-59；界面由 TK-61 实现）。

## 不做什么

- 不改动 `modelProvider`（环境变量组）机制本身——槽位只是**引用**它。
- 不为 Monitor 增加专用槽位。
- 不做按 profile 自动调成本预估（后续如有需要另立需求）。
- 不做全局 context 上限默认值，也不做按模型前缀的设置（D-9 落选方案）；context 上限只按「槽位 → 会话覆盖」两层解析。

## 改名：env profile → Model Provider（D-53 / TK-285）

- 内部字段 `envProfile(s)` 一律改为 `modelProvider(s)`（settings.json 的 `modelProviders`、project.json 会话的 `modelProvider`、Model Profile 槽位的 `modelProvider`、IPC / MCP 参数）；内置 id（如 `claude-official`）不变。
- 启动加载时自动迁移（幂等）：旧数据先备份为 `<文件>.bak-<时间>` 再改写；新旧键同时存在时以新键为准。迁移代码见 `src/main/migrations/modelProviderRename.ts`。
- MCP `profile_set` 的槽位参数旧名 `envProfile` 保留一个版本作别名，返回里提示改用 `modelProvider`。

## 迁移：槽位 modelProvider 改为必填（TK-288，用户 2026-11-23 补充）

- 启动加载 settings.json 时执行（幂等，先备份为 `settings.json.bak-<时间>`，写日志）。已有 Profile 中没填 `modelProvider` 的槽位：所有引用该 Profile 的项目里、绑定该槽位的会话都用同一个 provider → 填这个 provider（现有会话行为不变）；不一致或没有会话绑定 → 填 `claude-official`，不一致时日志列出受影响的会话。
- MCP `profile_set` 缺少槽位 provider 时报错，提示必填。
- 绑定槽位的会话，其写死的 `model` / `modelProvider` 字段保留不删，切回「写死模型」时作为初始值。
- 迁移代码：`src/main/migrations/slotProvider.ts`。

## 默认 Model Provider 与默认 Profile（TK-332 / D-61）

用途：在 `claude-official` 与 `claude-through-proxy` 之间切换时，只改「默认 provider」，不必逐个改 Profile；也可以删掉不再需要的 Profile。

### 数据模型

- `settings.defaultModelProvider`：默认 Model Provider 名，缺省 `claude-official`（内置 provider 也可设为默认）。
- `settings.defaultModelProfile`：默认模型 Profile 名，缺省未设置。
- 哨兵值 `@default`（shared 常量 `USE_DEFAULT`）：
  - Profile 槽位的 `modelProvider` 取它 = 使用默认 provider；
  - 项目的 `modelProfile` 取它 = 使用默认 Profile。
- provider 名与 Profile 名**禁止以 `@` 开头**（保存时校验，保留给哨兵值）。

### 解析顺序

`resolveSessionRuntime`（`src/shared/modelProfiles.ts`）：

1. 项目引用 `@default` → 解析成默认 Profile；未设置 / 不存在则回退并说明原因（「项目使用默认 Profile，但未设置默认 Profile」「项目使用的默认模型 Profile X 不存在」）；
2. 槽位 provider 为 `@default` → 解析成默认 provider（缺省 claude-official）；默认 provider 不存在则回退并说明原因；
3. 两层可叠加；其余回退规则不变（默认模型 + claude-official）。

所有使用有效配置的地方（启动参数、环境自检 / 模型一致性检查、限额徽标、会话表单「当前生效」）都走这条解析，传入当前默认值。

### 切换生效

修改默认 provider / 默认 Profile 后，与「Profile 内容或引用变更」同一机制：对比变化前后每个绑定槽位会话的**有效**模型与 provider，真的变了的才标记 freshOnNextStart（任务边界 / 空闲时自动重启），并写时间线「默认模型 Profile / Model Provider 已变更」；不依赖默认值的会话（写死模型、槽位显式指定 provider 的）不受影响。

### 删除规则

- 默认 Profile 不可删除，默认 provider 不可删除（保存前校验，提示先改设其他为默认）；
- 默认值必须存在（保存前校验）；
- 删除仍被项目引用的 Profile：设置页给出确认面板，可「改为使用默认 Profile 并删除」（一键迁移，需已设置默认 Profile；IPC `migrateProfileRefsToDefault`），或「直接删除」（沿用旧规则：项目回退为不使用）；
- **不自动迁移**用户已有的 Profile 和项目引用，由用户在界面自行切换。

### 界面

- Provider 页：每张卡片「设为默认」，当前默认标「默认」徽标（内置 claude-official 同）；默认 provider 的「删除」禁用；Profile 引用统计把选了「默认 provider」的槽位计入当前默认 provider。
- Profile 页：槽位 provider 下拉第一项「默认 provider（当前：xxx）」；卡片菜单「设为默认 Profile / 取消默认」，默认标徽标。
- 项目设置：Profile 下拉有「默认 Profile（当前：xxx）」；新建项目：已设置默认 Profile 时默认选中它（未设置沿用 Claude Official / 第一个）。
- MCP：`profile_set` 的槽位 provider、`project_profile_set` 的 name 均可传 `@default`。

## 智能 Profile（TK-333 / D-62）

按当前所在网络自动选用静态 Profile：例如公司网络走代理 provider、家里直连。

### 数据模型

- `settings.json` 的 `smartProfiles`：`{ <名字>: { kind: 'smart', gateways: [{ ip, mac?, profile }] } }`。名字不能以 `@` 开头，也不能与静态 Profile 重名。
- 映射的键是默认网关的 `{ ip, mac? }`（D-62 选 A）：
  - 带 MAC 时 IP 与 MAC 都相同才算同一个网络，所以同 IP 不同 MAC 是不同网络（不同地点的 `192.168.1.1`）；
  - 不带 MAC 的映射只按 IP 匹配；
  - 匹配时先找 IP + MAC 完全相同的映射，再找只按 IP 的。
- 映射目标只能是**静态** Profile：智能 Profile 不能嵌套。被映射的静态 Profile 不能删除（提示先改映射）。
- 项目可以直接引用智能 Profile，也可以经 `@default` 引用（默认 Profile 可以是智能 Profile）。
- 运行状态单独存在数据目录的 `smart-profiles-state.json`：每个智能 Profile 当前已确认的网关与静态 Profile，以及确认过的全部「IP + MAC → 静态 Profile」（`known`，D-148）。

### 解析链

项目引用 → `@default` 解析为默认 Profile → 智能 Profile 按**已确认**的网络换成静态 Profile → 槽位 → 槽位 provider 的 `@default` 解析为默认 provider。

当前网络还没确认时，会话**不启动**：派单、唤醒、自动启动都跳过它，左栏会话行显示「等待网络确认」。

### 网络检测

- 读默认网关：`route -n get default` 得到 IP 与网卡。
- 取 MAC（TK-348）：
  - 先读系统动态配置（`scutil`）。主服务 `State:/Network/Global/IPv4` → `PrimaryService`，再读 `State:/Network/Service/<主服务>/IPv4` 的 `ARPResolvedIPAddress` / `ARPResolvedHardwareAddress`。这一对值是 configd 联网时对路由器做 ARP 的结果，`ARPResolvedIPAddress` 等于默认网关时才采用。
  - 原因：实测 macOS 27 对 app 拉起的 `arp`、`ndp`、`netstat` 和自带的 sysctl 程序一律做隐私脱敏（ARP 表为空、链路地址打码），「本地网络」授权打开后也一样（TK-344）；读 SCDynamicStore 不受影响，结果与终端 `arp -n` 一致。
  - 读不到（VPN 等主服务的路由器不是默认网关、没有记录）时回退到 `arp -n <ip>`：读不到先向网关发 UDP 包、`ping -c 1` 一次再读。
  - 仍读不到就只按 IP 识别，确认框里注明「未取到 MAC」。
- 网关检测的每一步写入 `<数据目录>/logs/gateway.log`，MAC 打码（TK-344）。
- 检测时机：app 启动、系统唤醒（`powerMonitor` resume）、界面在线 / 离线变化，外加 ≥30 秒一次兜底轮询。
- 只有存在引用智能 Profile 的项目时才检测。
- 读不到网关（断网）不算变化。连续两次读到同一个新网关才算变化（防抖）。

### 网络变化时

**自动切换（D-148）**：当前网关取到了 MAC，且用户以前确认过「这个 IP + MAC 使用现在映射的静态 Profile」时，不弹框：停下受影响的会话、换用映射的静态 Profile、恢复，时间线记一条事件；静态 Profile 没变时会话不停。正在等确认时换到这样的网络，确认框自动撤掉。改了映射的静态 Profile 后，下次遇到该网络重新确认一次。

其余情况（新网络、没取到 MAC、手填后还没确认过的映射）按下面的步骤确认：

1. 使用该智能 Profile、且绑定了槽位的会话，按休眠方式暂停：保留会话记录，恢复时 `--resume`。
   - 名下进行中的任务保留负责人，不催办、不派新任务。
   - 时间线记一条事件。
2. 每个智能 Profile 弹一个 app 级确认框（所有窗口同步；没有可见窗口时打开总览窗口）：
   - **已有映射**：显示网关 IP / MAC / 网卡、之前使用的 Profile、映射到的静态 Profile 及其 6 个槽位，按钮「使用此 Profile 继续」「改选其他 Profile」「取消并退出」；
   - **没有映射**：显示网关，下拉选择静态 Profile 并预览槽位。确认后保存映射：有 MAC 时按 IP + MAC 保存，否则只按 IP 保存。
3. **确认**：记下确认状态，恢复会话。生效配置（模型 / provider）变了的会话按「切换生效」规则重开并写时间线；没变的直接 `--resume`。
   - 检测到的网络与最近一次确认的网络相同时（例如重启 app、断网后又连回同一网络）不弹框，直接恢复；换到别的网络时，能自动切换的自动切换，否则弹框，已有映射时用「已有映射」形态。
4. **取消**：终止全部项目的 agent 并退出 app，同时清除这些智能 Profile 当前的确认状态；下次启动时仍在这个网络，会再次询问。以前确认过的 IP + MAC 不受影响，回到那些网络仍自动切换。

### 界面

- 设置 →「模型」→「Profile」：「＋ 新建 Profile」可选「静态 Profile」或「智能 Profile」。
- 智能 Profile 卡片：
  - 映射表「网关 IP / 网关 MAC / 静态 Profile」，可增删改；MAC 留空 = 只按 IP 匹配；可一键「添加当前网络」；
  - 显示当前网络（IP + MAC）与已确认的静态 Profile、被哪些项目引用；
  - 菜单里可「设为默认 Profile」或删除。
- 项目设置与新建项目的 Profile 下拉列出智能 Profile，带「（智能）」标识。
- 会话设置的「当前生效」：经智能 Profile 时注明按当前网络选用的静态 Profile；未确认时显示「等待网络确认」。
