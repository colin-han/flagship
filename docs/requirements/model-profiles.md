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
| `worker-high` | H 档 worker（可做 1–2 级任务） |
| `worker-middle` | M 档 worker（可做 2–4 级） |
| `worker-low` | L 档 worker（可做 4–5 级） |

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

## 切换生效（D-51 q3 选 A + 补充）

- profile 内容（模型或 modelProvider）或项目引用变更**即时保存**。
- **新拉起的会话**直接用新的模型与 modelProvider。
- **运行中的会话**沿用现有单会话改模型/改 modelProvider 的机制：界面提示"配置已变更"，**当前执行中的任务完成后自动应用新配置并重启**，不提供手动一键重启按钮。
- 写死模型的会话不受任何影响。

## 界面

1. **设置页——模型 Profile 管理**：组列表；新建 / 编辑 / 删除 / 复制组；每组 6 个槽位各两个选择器——**模型**（复用现有模型选择组件：预设别名 + 自定义 id，自定义 id 记入"用过的自定义模型"）与 **Model Provider**（必填，下拉列出全局 Model Provider，无空选项；新建 Profile 的槽位默认 `claude-official`）。
2. **项目设置 / 新建项目表单**：项目设置里选择引用的 profile（可空 = 不使用）。**新建项目（TK-298）**：表单不再逐个选会话模型，只有一个**必选**的模型 Profile 下拉（默认 `Claude Official`，不存在则第一个；一个 Profile 都没有时提示先去设置页创建并禁用「创建」）；新项目的会话全部绑定槽位（architect → plan，triage / task-manager → triage，reviewer → reviewer，worker-1 → worker-high，worker-2 / 3 → worker-middle，worker-4 → worker-low），显示名自动为 W-H-1 / W-M-1 / W-M-2 / W-L-1；写死的 model / modelProvider 保持默认值，只作槽位无法解析时的回退，界面不展示。想单独改某个会话的模型，建好后到会话设置里改。
3. **会话表单（新建 / 编辑，含 Monitor）**：模型配置二选一——「跟随 Profile 槽位」（下拉 6 槽位）或「写死模型」。**选「跟随 Profile 槽位」时只显示槽位选择，隐藏模型、自定义模型和 Model Provider；选「写死模型」时才显示模型和 Model Provider**（用户 2026-11-23 补充）。context 上限两种方式都保留。绑定 worker 槽位时显示对应档位标签（如 worker-high = H 档）。

## 不做什么

- 不改动 `modelProvider`（环境变量组）机制本身——槽位只是**引用**它。
- 不为 Monitor 增加专用槽位。
- 不做按 profile 自动调 contextLimit / 成本预估（后续如有需要另立需求）。

## 改名：env profile → Model Provider（D-53 / TK-285）

- 内部字段 `envProfile(s)` 一律改为 `modelProvider(s)`（settings.json 的 `modelProviders`、project.json 会话的 `modelProvider`、Model Profile 槽位的 `modelProvider`、IPC / MCP 参数）；内置 id（如 `claude-official`）不变。
- 启动加载时自动迁移（幂等）：旧数据先备份为 `<文件>.bak-<时间>` 再改写；新旧键同时存在时以新键为准。迁移代码见 `src/main/migrations/modelProviderRename.ts`。
- MCP `profile_set` 的槽位参数旧名 `envProfile` 保留一个版本作别名，返回里提示改用 `modelProvider`。

## 迁移：槽位 modelProvider 改为必填（TK-288，用户 2026-11-23 补充）

- 启动加载 settings.json 时执行（幂等，先备份为 `settings.json.bak-<时间>`，写日志）。已有 Profile 中没填 `modelProvider` 的槽位：所有引用该 Profile 的项目里、绑定该槽位的会话都用同一个 provider → 填这个 provider（现有会话行为不变）；不一致或没有会话绑定 → 填 `claude-official`，不一致时日志列出受影响的会话。
- MCP `profile_set` 缺少槽位 provider 时报错，提示必填。
- 绑定槽位的会话，其写死的 `model` / `modelProvider` 字段保留不删，切回「写死模型」时作为初始值。
- 迁移代码：`src/main/migrations/slotProvider.ts`。
