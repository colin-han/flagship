# 手机远程查看与干预（mobile）

> 关联讨论：`D-48`（2026-11-21 定论）。阶段：P-6。

## 1. 目标

用户不在电脑前时，用手机（**Android**，Chrome 浏览器）查看所有项目的运行情况。发现问题后，可以在手机上做有限的干预。

## 2. 已定决定（D-48）

| 项 | 决定 |
|---|---|
| 手机 | Android（Chrome，可“添加到主屏幕”作为 PWA 使用） |
| 中继 | **阿里云函数计算 FC，中国大陆地域**，绑定用户**已备案**的自定义域名（用户自备 / 去备案）；数据存 OSS（D-48，费用对比见 TK-269） |
| 取指令 | 电脑端 **10 秒短轮询**（FC 按请求时长计费，不挂长轮询） |
| 推送 | **不做**。用户自己打开页面查看 |
| 第一版干预 | ① 回答待确认的问题（表单点选 / 文字）；② 给某个项目的主入口发消息；③ 暂停 / 恢复 / 重启 worker 或会话 |
| 展示的状态 | 待确认问题、会话与 worker 状态、Claude 5 小时额度 / 周额度、各项目 roadmap 进度、**电脑在线心跳**、**health-monitor 告警** |
| 安全 | 端到端加密，中继只见密文；不传代码；指令白名单 |

## 3. 结构

```mermaid
flowchart LR
  subgraph Mac[电脑]
    F[Flagship app<br/>RemoteService]
  end
  subgraph Cloud[阿里云 FC 大陆 + 备案域名]
    R[relay<br/>Web 函数，只见密文]
    S[手机网页静态文件]
    O[(OSS<br/>通道 / 快照 / 指令)]
  end
  subgraph Phone[Android 手机]
    P[PWA]
  end
  F -- "PUT 快照（每次变化 / 至少 60s 一次）" --> R
  F -- "GET 指令（每 10s 短轮询，只出站）" --> R
  P -- "GET 快照（页面可见时每 15s）" --> R
  P -- "POST 指令" --> R
  P -- "加载页面" --> S
  R --- O
```

- **电脑只发出站连接**：不开端口，不需要公网 IP。
- **中继可移植**：Node ≥ 20 的单个 HTTP 服务（`relay/server.mjs`），只做“按通道存最新快照 + 指令队列”。
  - 存储层可替换：`memory`（测试）/ `file`（自建服务器）/ `oss`（FC 部署，默认）。
  - 同一份代码既能 `node server.mjs` 在服务器上跑，也能作为 FC **Web 函数**（自定义运行时，监听 FC 指定端口）部署；以后换平台只需换存储与部署方式。
- 手机网页的静态文件由中继顺带提供（`/m/`）。

## 4. 配对与密钥

1. 在电脑上打开「设置 → 手机远程」，填写中继地址，以及中继的**管理口令**（部署中继时生成，存入 app 密钥库，不进 settings.json）。点「配对新手机」。
2. app 生成以下随机值（都用 CSPRNG）：
   - `channelId`：128 位；
   - `K`：256 位对称密钥；
   - `deskToken`、`phoneToken`：各 256 位。
3. app 调用中继 `POST /v1/channels` 登记通道，用管理口令鉴权，只提交两个 token 的 SHA-256。
4. app 显示二维码，内容为 `https://<中继>/m/#c=<channelId>&k=<K>&t=<phoneToken>`（base64url）。
   - **`#` 后面的片段不会发给服务器**，中继永远拿不到 `K`。
5. 手机扫码打开页面。页面把三个值存进 IndexedDB，并立即用 `history.replaceState` 清掉 URL 片段。
6. 撤销：在电脑上「撤销配对」→ `DELETE /v1/channels/:id`，同时删除本地的密钥。每台手机单独配对，可以分别撤销。

`K`、`deskToken` 存在 app 密钥库（safeStorage），与其他 token 同等待遇，不写日志、界面不回显。

电脑端实现说明（TK-267）：
- 手机远程的密钥单独存在数据目录的 `remote-secrets.json`（同样经 safeStorage 加密），不混进模型 profile 的密钥列表；设置页只显示"已设置 / 未设置"。中继地址与已配对手机的名称 / 配对时间存在 `remote.json`（不含任何密钥）。
- 二维码用 [`qrcode-generator`](https://www.npmjs.com/package/qrcode-generator)（MIT、零依赖、纯 JS，约 50KB）在主进程本地生成 SVG：二维码内容含 `K`，绝不能交给外部服务生成；自己实现 QR 编码（Reed-Solomon、掩码选择）代码量大且易错，引入这个成熟的小库更稳妥。
- 配对链接只以二维码形式出现在设置页，不以文字显示；关闭二维码后无法再次查看（需要的话撤销后重新配对）。
- 已有配对时不允许更换中继地址（先撤销全部配对）。

## 5. 加密

- 算法：**AES-256-GCM**。电脑端用 Node `crypto`，手机端用 WebCrypto。
- 每条消息都用随机 96 位 IV。
- AAD（附加认证数据）为 `channelId|kind|seq`，`kind` 取 `snapshot` 或 `command`。这样中继无法把快照当成指令重放，也无法调换顺序。
- 线上格式（JSON）：`{ "v": 1, "seq": <整数>, "iv": <b64url>, "ct": <b64url> }`；`ct` = 密文 ‖ 16 字节 GCM tag（Node 与 WebCrypto 一致）。
- **seq 规则**（TK-271 核对，两端实现一致）：
  - 快照：电脑端 `seq = max(该通道上次 seq + 1, Date.now())`（毫秒，单调递增）；
  - 指令：手机端 `seq = Date.now()`；电脑端**不**用 seq 判重放（防重放靠指令里的 `id` 与 `ts`，见第 10 节），seq 只用于 AAD 绑定，使密文不能被换成别的 seq / kind / 通道。
- WebCrypto 只能在 HTTPS 下使用，所以**中继必须提供有效的 HTTPS 证书**，见第 9 节。

## 6. 中继接口（`relay/`）

所有接口都要 `Authorization: Bearer <token>`，中继存的是 token 的 SHA-256，用常量时间比较。

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `POST /v1/channels` | 管理口令 | 登记通道 `{channelId, deskTokenHash, phoneTokenHash}` |
| `DELETE /v1/channels/:id` | deskToken | 撤销通道，删除其全部数据 |
| `PUT /v1/channels/:id/snapshot` | deskToken | 保存最新快照，覆盖旧的；正文 ≤ 512KB；中继记录收到的时间 `receivedAt` |
| `GET /v1/channels/:id/snapshot` | phoneToken | 返回 `{ msg, receivedAt, now }`；手机端用 `now - receivedAt` 判断电脑是否离线 |
| `POST /v1/channels/:id/commands` | phoneToken | 指令入队；单条 ≤ 16KB；队列最多 50 条，每条保留 10 分钟 |
| `GET /v1/channels/:id/commands?wait=<秒>` | deskToken | 有指令立即返回并出队；没有时最多挂起 `wait` 秒（服务器部署）。**FC 部署下忽略 `wait`，立即返回空**，电脑端改为每 10 秒拉一次 |
| `GET /m/*` | 无 | 手机网页静态文件 |

- **限流**：每个通道每分钟最多 60 次请求，管理接口每分钟最多 5 次。
- **持久化**：通道登记、最新快照、指令队列都存在存储层（FC 部署下为 OSS），实例被回收后不丢。
  - FC 配置**最大实例数 1**、单实例并发约 20：限流计数、出队加锁都在进程内完成即可正确；实例回收后限流计数清零可以接受。
  - 指令出队：读队列 → 删除已取出的条目 → 写回，在单实例内串行执行，避免重复投递。
  - 中继依赖：OSS 访问允许引入官方 SDK（`relay/package.json` 单独管理，不进 app 的依赖），或用 Node `crypto` 自行签名；二选一由实现任务决定。
- **日志**：只记方法、路径、状态码和耗时，不记正文和 token。
- **响应头**：严格的 CSP（`default-src 'self'`）、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`。
- **指令响应格式**（TK-267 电脑端按此实现）：`GET .../commands` 返回 `{ "commands": [<线上消息>, ...] }`，取出即出队；没有指令时返回 `{ "commands": [] }`。电脑端也接受直接返回数组；结构不合法的消息丢弃。
- **长轮询 / 短轮询都支持**：部署平台不支持挂起请求（如函数计算）时，中继可以立即返回空列表；电脑端发现"3 秒内返回且为空"就隔 10 秒再拉（D-48 FC 方案的短轮询间隔），否则立即发起下一次。拉取失败按 5 秒起翻倍、上限 60 秒退避。
- 错误响应可带 `{ "error": "<原因>" }`，电脑端显示原因（不含 token）。撤销时中继返回 404（通道已不存在）视为成功。

## 7. 快照（电脑 → 手机，加密前的明文）

```ts
interface RemoteSnapshot {
  v: 1
  generatedAt: string        // ISO
  appVersion: string
  quota?: {                  // Claude 账号额度（见第 8 节），取不到时省略
    fiveHour?: { usedPct: number; resetsAt?: string }
    weekly?: { usedPct: number; resetsAt?: string }
    updatedAt: string
    source: string           // 数据来源说明
  }
  projects: Array<{
    slug: string; name: string
    state: 'running' | 'hibernated' | 'closed'
    needsUser: Array<{ id: string; title: string; body: string /* markdown，截断到 4KB */; questions?: FormQuestion[]; since: string }>
    sessions: Array<{ name: string; role: string; status: string; tier?: 'H' | 'M' | 'L'; task?: string; disabled?: boolean; problem?: string }>
    active: Array<{ id: string; title: string; status: string; assignee?: string; level?: number }>
    pendingCount: number
    roadmap: Array<{ id: string; title: string; status: string; finished: number; total: number }>
    monitorAlerts: Array<{ monitor: string; ts: string; text: string /* ≤ 300 字 */ }>   // 近 24 小时，最多 20 条
  }>
  acks: Array<{ cmdId: string; ok: boolean; message: string; at: string }>   // 最近 20 条指令的执行结果
}
```

- **不包含**：代码、diff、终端输出、文件内容、事件全文、token、环境变量。讨论正文是用户与 agent 的文字，属于用户本来就要看的内容。
- 数据尽量复用总览窗口（`OverviewService`，TK-211）和 Roadmap 进度条（TK-258）的汇总，不另写一套。
- **上传节奏**：
  - 内容变化后合批，间隔 5 秒，同时最快 15 秒传一次；
  - 没有变化时，至少每 60 秒重传一次，作为心跳；
  - 手机端看到 `now - receivedAt > 180 秒`，就显示“电脑离线（自 hh:mm）”。

## 8. Claude 额度

- 要显示 5 小时额度和周额度的已用百分比和重置时间。
- 数据来源需要调研（独立任务）。优先找 Claude Code `/usage` 背后的同一份数据，读取方式必须稳定、只读。
  - 凭据只在本机使用，**只上传数字**；
  - 读取频率不高于每 5 分钟一次。
- 取不到时，退回 TK-224 的限额事件，只显示“已触顶，预计 hh:mm 重置”。
- 电脑端的总览窗口也显示同样的额度，作为附带收益。

## 9. 中继部署（D-48：阿里云 FC 大陆地域）

**用户准备**（部署前确认）：
- 阿里云账号（实名），开通函数计算 FC 与 OSS；
- 一个**已在阿里云完成 ICP 备案**的域名（大陆地域的 FC 绑定自定义域名必须备案；FC 默认域名会强制下载网页，手机页面不能用）；
  - 单独使用 FC 能否在阿里云办理接入备案，需用户在备案中心确认；不行时需要一个备案服务号（通常来自一台大陆 ECS / 轻量服务器）；
- HTTPS 证书：阿里云免费 DV 证书或 Let's Encrypt，上传到 FC 自定义域名。

**部署形态**：
- FC **Web 函数**，运行 `relay/server.mjs`；HTTP 触发器；绑定自定义域名 + HTTPS；规格取最小档（如 0.05 vCPU / 128MB，以控制台可选为准）；**最大实例数 1**；
- OSS：一个私有 Bucket，与函数同地域，走内网 endpoint；
- **权限**：给函数配置 RAM 角色，只授予该 Bucket 指定前缀的读写；函数通过运行时注入的 STS 临时凭据访问 OSS，**不在代码、配置、仓库里放 AccessKey**；
- 管理口令：作为函数的环境变量配置（只存在 FC 控制台），中继只比较其 SHA-256。

**费用估算**（TK-269，按 2026-11 官方计费规则；单价以控制台为准）：
- 约 35 万次请求 / 月，每次约 0.1 秒，实际 CU 费用约 0.5 元 / 月，但 FC **每小时最低 0.01 元**，合计约 **7.2 元 / 月**；
- OSS 存储可忽略，请求费约 0.5 元 / 月；流量约 5GB / 月，在 CDT 中国内地 20GB 免费额度内；
- 总计约 **8 元 / 月（约 90 元 / 年）**，另加域名费用。

**证书续期**：
- 免费证书有效期约 90 天，需要定期更新 FC 自定义域名上的证书；
- 仓库提供可选的续期脚本（在用户自己的电脑上运行：acme.sh DNS-01 申请 + 阿里云 CLI 更新 FC 证书），所需的 RAM 子账号 AccessKey 只授予 DNS 与 FC 自定义域名权限，存在用户本机的 CLI 配置里，不进仓库；
- 证书到期前，电脑端在设置页「手机远程」提示（中继返回证书到期时间，或电脑端检查 TLS 证书有效期）。

**仓库提供**：
- `relay/README.md`：FC + OSS 一步步部署说明（含 RAM 角色权限策略示例、最大实例数、自定义域名与证书）；保留自建服务器（`file` 存储 + systemd）部署作为备选；
- FC 部署描述（如 Serverless Devs `s.yaml`，可选）；
- 生成管理口令的脚本；证书续期脚本（可选）。

## 10. 指令（手机 → 电脑，加密前的明文）

```ts
type RemoteCommand = { id: string /* 8–64 位字母数字或 -（正则 ^[A-Za-z0-9-]{8,64}$），手机端用 crypto.randomUUID() */; ts: string; project: string } & (
  | { type: 'answer'; discussionId: string; formKey?: string /* 取自快照 needsUser[].formKey；表单已作答 / 已变化时电脑端拒绝 */; answers?: FormAnswers /* 题目 id → { picked: number[]; text?: string } */; text?: string }
  | { type: 'message'; text: string }                                   // 发到该项目主入口，等同于在电脑上输入
  | { type: 'session'; session: string; action: 'pause' | 'resume' | 'restart' }
)
```

电脑端执行规则：
- **白名单**：只认上面三种 `type`，其他类型一律拒绝。
- **防重放**：`ts` 早于 10 分钟就拒绝；最近 1000 个 `id` 去重。
- **执行方式**：
  - `answer`：走与界面表单相同的答复路径（`assembleAnswer` → 讨论回复）；
  - `message`：走主入口用户输入的同一路径，会经过防发错项目检查；如果检查要求确认，就按“取消”处理，并在 ack 里说明；
  - `session`：
    - `pause` / `resume` 对应 worker 的临时禁用 / 启用（TK-215）；
    - `restart` 走现有的会话重启路径，非 worker 会话只支持 `restart`。
- **审计**：每条指令都在该项目时间线记一条“来自手机：…”事件，执行结果写进下一次快照的 `acks`。
- 电脑端补充（TK-267）：无法解密（AAD 不符 / 密钥不对）的消息直接丢弃、只记日志，不回 ack（没有可信的 `id`）；白名单 / 防重放拒绝的回失败 ack；项目未在电脑上打开时指令失败。审计事件类型为 `remote_command`，时间线归入「用户消息」分组。

## 11. 手机网页（PWA，`mobile/`）

- 纯静态页面，不依赖 CDN；尽量小，目标 < 150KB。
- 适配 Android Chrome，可安装到主屏幕；service worker 只缓存页面外壳，不缓存数据。
- **首页**：
  - 电脑在线状态；
  - 额度条：5 小时和周额度；
  - 各项目卡片：待确认数、异常会话数、执行中任务数，以及 roadmap 小进度条。
- **项目页**：
  - 待确认问题：表单可点选，与桌面端同样的题型；
  - 会话列表：带暂停 / 恢复 / 重启按钮，操作前二次确认；
  - 执行中任务；
  - Monitor 告警；
  - 底部的消息输入框，用来发到主入口。
- **对接约定**（TK-271 逐条核对 PWA 与电脑端实现，一致）：
  - 鉴权：`phoneToken` 取自配对链接片段里的 `t`，放 `Authorization: Bearer` 头，页面读到后立即 `history.replaceState` 清掉片段；
  - `GET /v1/channels/:id/snapshot` 返回 `{ msg, receivedAt, now }`（`msg` 是线上消息对象，PWA 也容忍 JSON 字符串）；
  - `GET .../commands` 返回 `{ commands: [...] }`；
  - 指令明文字段：`id`（见第 10 节正则）、`ts`（ISO）、`project`（slug）、`type` 及各类型字段；答复带 `formKey` 与 `answers`；
  - ack：快照 `acks` 里 `{ cmdId, ok, message, at }`，PWA 按 `cmdId` 匹配，缺失 = 等待电脑执行。
- **刷新**：页面可见时每 15 秒拉一次快照；发出指令后显示“已发送，等待电脑执行”，直到 `acks` 里出现结果。

## 12. 已知残留风险

- 手机网页由中继提供。如果用户的阿里云账号或函数被攻破，攻击者可以改网页脚本、窃取手机上保存的密钥。账号由用户自己持有，风险可以接受（建议开启阿里云账号 MFA）。缓解措施有两条：
  - 电脑端在配对界面显示网页文件的哈希，供手动核对；
  - 撤销配对后，旧密钥立即作废。
- 手机丢失：在电脑上撤销该手机的配对即可。
