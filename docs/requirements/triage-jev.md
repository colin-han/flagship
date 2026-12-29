# 用 Jev 实现 triage 路由：实验方案

> 来源：用户输入「尝试使用 Jev 来实现 triage」（D-87）。目标：降成本、降延迟，先做实验。

> 项目打开「消息直达 Architect」（[lead-slot.md](lead-slot.md)，TK-555）后，该项目不再使用本文的路由，也不调用 Jev。

## 当前决定
- **2026-12-08（用户）**：「实现 jev 作为 triage，添加系统开关，选择使用 jev 或 haiku 做 triage，不动 task-manager」。
  - 跳过影子模式，直接实现，由 **TK-467** 执行。
  - 全局设置「triage 路由」有两个选项：Haiku 会话（现状，默认）、Jev。
  - Jev 模式下：
    - confidence 达到阈值（默认 0.8）时，由 app 直接投递；
    - 低于阈值、接口出错或超时，回落给 triage 会话；
    - 带明确标记的输入不调用 Jev。
  - task-manager 的职责和提示词不变。
  - 选 Jev 后，**所有项目**的用户输入原文和看板标题都会发给 TypeSafe（原先只同意 flagship 项目，现在改为全局开关，由用户自己决定是否打开）。
- **2026-12-07**：先只对 flagship 项目做第 1 步离线评测；API key 由用户填进密钥库（`TYPESAFE_API_KEY`）。

## 离线评测结果（TK-432 / TK-443，本机报告）

> 离线评测功能已于 2026-12-09 删除（TK-486，用户决定），评测结论保留在本节；Jev 分诊、Jev API key 设置与成本记账不受影响。评测留下的历史花费记录继续显示在状态窗口「未归属 / Jev（评测）」下。

| 指标 | Jev | Haiku |
|---|---|---|
| 与 triage 历史收件人一致率 | 67% | 82% |
| 延迟 p50 | 315ms | 6s |
| 单条费用 | $0.00006 | $0.00023 |
| 多轮答案完全相同 | 94% | 89% |

Jev 按置信度阈值的覆盖率与一致率：
- ≥0.7：覆盖 57%，一致 77%
- ≥0.8：覆盖 43%，一致 81%
- ≥0.9：覆盖 29%，一致 86%

最主要的分歧：历史上 triage 送给 architect 的界面类需求，Jev 常选 worker。实现时，worker 只在被 @ 时才作为候选。

## Jev 是什么
- TypeSafe AI 的托管 API（`POST https://api.typesafe.ai/v1/systemone`），不生成文字，只回答类型化的问题：
  - Choice：多选一，附 confidence；
  - Noul：是 / 否；
  - Score：打分。
- 只有托管服务；不能调工具，也不能写回复。

## 方案：app 内置路由器 + triage 会话兜底

```mermaid
flowchart LR
  U["用户输入"] --> S{"triage 路由开关"}
  S -- "Haiku（默认）" --> T["triage 会话（现状）"]
  S -- "Jev" --> M{"有明确标记？"}
  M -- "是" --> D2["照现有规则：交 triage 会话按标记原样转发"]
  M -- "否" --> J{"Jev 选收件人"}
  J -- "confidence 达到阈值" --> D["app 直接投递，记 routed（Jev）"]
  J -- "低于阈值、出错或超时" --> T
```

## 实现与开关（TK-467）

### 设置
- 全局设置（设置页「会话」分区，所有项目共用，保存后立即生效）：
  - **triage 路由**：`Haiku 会话（现状，默认）` / `Jev`，对应 `settings.json` 的 `triageRouter`（缺省 = haiku）。
  - **置信度阈值**：`jevConfidence`，0.5–1，缺省 0.8；只在选 Jev 时可编辑。
- 选 Jev 需要密钥库里有 `TYPESAFE_API_KEY`（「高级与诊断」里的 Jev API key 区填写，加密存放）。**没有 key 时开关保存后仍按 Haiku 会话分诊**，设置页同时显示提示。
- 选 Jev 时设置页写明：用户输入原文和看板任务标题会发送给第三方服务 TypeSafe。

### 投递流程（主进程，`UserInputService.sendUserInputTo` 在写入 triage 之前）
1. 开关为 Haiku，或没有 key：与以前完全相同，写进 triage 会话。
2. 输入带明确标记——`@会话`、`@Monitor / 计划任务`、回复某条消息、`/skill`——不调用 Jev，照现有规则写进 triage（`[to: …]`、`[回复 …]` 等标记原样保留）。`@讨论 / 任务 / 阶段 / 文档` 和 Roadmap 面板的输入本来就走各自的专用路径（不经 triage 分诊），不受开关影响。
3. 其余输入调用 Jev（`maxRetries=0`，超时 2 秒），候选只有 **architect** 与 **task-manager**（沿用 triage 现行规则：worker 只在被 @ 时才是收件人；triage、Monitor 不在候选里）。state 里带最近 3 条输入及其收件人、会话职责、未完成任务的「任务号 + 标题」。
4. 结果：
   - `confidence ≥ 阈值` 且选中的是候选：app 唤醒收件人，向它注入 `[input #n]` + `用户消息：<原文>`（与 triage 转发格式一致，收件人仍可用 `input_handoff` 转交；休眠先唤醒）。它按用户消息投递：收件人忙碌时也立即写出，还没写出的落盘，重启后补送一次（TK-616）。**写出时**才记送达记录（没有时间线数据库时记 `routed` 事件 `→ <会话>: …`），说明里带 `由 Jev 路由，confidence 0.xx`，时间线据此显示「→ 收件人」；此前这条消息仍算未送达：超过 2 分钟告警，可以重新发送。回复直达、triage 没转发时的兜底转交同样处理。
   - 低于阈值、接口报错、超时、选了候选之外的会话：回落给 triage 会话，行为与 Haiku 模式一致；时间线记一条 `Jev 路由回落 triage（输入 #n）：<原因>`。
5. 同一项目里经过 Jev 的输入串行处理（先发的先投递），避免回落和直接投递互相乱序。
6. 不变的部分：task-manager 的职责与提示词；triage 会话保留，负责回落的输入和 app 事件；重新发送（`resendInput`）、改发到其他项目都直接交 triage。

### 测试
`tests/main/controller/userInputJev.test.ts`：Jev 客户端用注入的 fetch、超时用手动时钟（不访问网络、不依赖真实耗时），覆盖开关为 Haiku 走原路径、没有 key 保持现状、高置信直接投递、低置信 / 报错 / 超时 / 候选之外回落、明确标记不调用 Jev、串行顺序；忙碌时写出、落盘补送、超时告警与重发见 `userInputDelivery.test.ts`。

## 风险
- **隐私**：输入原文和看板标题会发给第三方。默认关闭，打开时设置页写明。
- **依赖第三方**：服务处于早期访问阶段；有兜底，服务挂了也不影响使用。
- **路由质量**：一致率低于 Haiku，靠阈值和兜底控制。上线后看时间线里 Jev 路由的条目，再决定是否调整阈值。
