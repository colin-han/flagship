# 模型 Profile（快速切换多会话模型）

> 来源：用户 2026-11-22 需求；设计确认讨论 D-51（4 项确认 + 2 条补充）；2026-11-22 用户补充：每个槽位的模型还应能指定使用哪个 envProfile。本文档是实现任务的唯一依据。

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

**不新增 watcher 专用槽位**（D-51 q4 补充）：watcher 会话从上述 6 个槽位中选择绑定（一般为 `triage` 或 `plan`），或写死模型。

## Profile

- **全局定义**，所有项目共享（D-51 q2 选 A）：存于 app 全局设置（`settings.json`，模型名非敏感，不入密钥库）。
- 结构：`modelProfiles: Record<string, Record<Slot, ModelSlotSpec>>`——profile 名（如 `性能组` / `性价比组`）→ 6 个槽位各自的规格：

  ```ts
  interface ModelSlotSpec {
    /** 模型 id：别名（如 opus）或完整 id（如 glm-5.3-flash） */
    model: string
    /** 该槽位使用的 envProfile（环境变量组名）；缺省 = 沿用会话自身的 envProfile（用户 2026-11-22 补充） */
    envProfile?: string
  }
  ```

- 支持增、删、改、复制组；每组 6 个槽位全部必填（`model` 必填，`envProfile` 可空）。

## 项目引用

- `ProjectConfig.modelProfile?: string`：引用全局 profile 名；缺省 = 不使用（所有会话按各自配置运行，即现状）。
- 引用的 profile 被删除时：项目回退为"不使用"，界面提示。

## 会话配置

`SessionConfig` 新增：

```ts
/** 绑定的 profile 槽位；设置后实际模型跟随项目引用的 profile 切换，写死的 model 字段仅作回退 */
profileSlot?: 'plan' | 'triage' | 'reviewer' | 'worker-high' | 'worker-middle' | 'worker-low'
```

- **绑定槽位**：实际模型与 envProfile 都按槽位解析——模型 = 槽位的 `model`；envProfile = 槽位的 `envProfile`，**槽位未指定时沿用会话自身的 `envProfile` 不变**。worker 的档位（tier）由槽位直接决定（`worker-high` → H，`worker-middle` → M，`worker-low` → L），不再按模型推断。
- **写死模型**（不设 `profileSlot`）：用现有 `model` / `envProfile` 字段，完全不受 profile 影响（现状行为）。
- watcher 会话同样支持两种模式（见上）。
- 槽位解析出的模型别名仍按解析出的 envProfile 的 `ANTHROPIC_DEFAULT_*_MODEL` 映射——即**槽位可覆盖 envProfile，缺省沿用会话配置**（用户 2026-11-22 补充）。

## 解析与回退

```
有效模型   = profileSlot 存在 且 项目引用的 profile 存在 且 该槽位有模型
            ? profile[slot].model
            : cfg.model（现状回退）
有效 envProfile = profileSlot 解析成功 且 槽位指定了 envProfile
            ? profile[slot].envProfile
            : cfg.envProfile（沿用会话自身配置）
```

- 回退发生时（profile 不存在 / 槽位缺失 / 模型名为空）在界面与时间线提示"Profile 槽位缺失，已回退到会话自带模型"。
- 槽位引用的 envProfile 名在环境 Profile 列表中不存在时同样回退到会话自身 envProfile 并提示。

## 切换生效（D-51 q3 选 A + 补充）

- profile 内容（模型或 envProfile）或项目引用变更**即时保存**。
- **新拉起的会话**直接用新的模型与 envProfile。
- **运行中的会话**沿用现有单会话改模型/改 envProfile 的机制：界面提示"配置已变更"，**当前执行中的任务完成后自动应用新配置并重启**，不提供手动一键重启按钮。
- 写死模型的会话不受任何影响。

## 界面

1. **设置页——模型 Profile 管理**：组列表；新建 / 编辑 / 删除 / 复制组；每组 6 个槽位各两个选择器——**模型**（复用现有模型选择组件：预设别名 + 自定义 id，自定义 id 记入"用过的自定义模型"）与 **env profile**（下拉列出全局环境 Profile，含空选项"沿用会话配置"，默认空）。
2. **项目设置 / 新建项目表单**：选择引用的 profile（可空 = 不使用）。
3. **会话表单（新建 / 编辑，含 watcher）**：模型配置二选一——「跟随 Profile 槽位」（下拉 6 槽位）或「写死模型」（现有输入框）。绑定 worker 槽位时显示对应档位标签（如 worker-high = H 档）。

## 不做什么

- 不改动 `envProfile`（环境变量组）机制本身——槽位只是**引用**它，可覆盖会话默认值。
- 不为 watcher 增加专用槽位。
- 不做按 profile 自动调 contextLimit / 成本预估（后续如有需要另立需求）。
