# Flagship 手机远程中继（relay）

只存**密文**的小服务：按通道保存电脑上传的最新快照和手机投递的指令队列，并顺带提供手机网页（`/m/`）。
规格见 `docs/requirements/mobile.md` 第 3、6、9 节；D-48 已定：**阿里云函数计算 FC（大陆地域）+ OSS + 已备案域名**，电脑端每 10 秒短轮询取指令。

- Node ≥ 20，**零依赖**，单文件 `server.mjs`；整个 `relay/` 目录（或 `build-fc-package.sh` 的产物）拷到服务器上，`node server.mjs` 即可运行。
- 中继拿不到加密密钥 `K`（只在二维码的 `#` 片段里，不发给服务器），也不记录正文和 token。
- 存储层可替换：`oss`（FC 部署，默认）/ `file`（自建服务器）/ `memory`（测试）。

## 配置（环境变量）

| 变量 | 说明 | 默认 |
|---|---|---|
| `RELAY_ADMIN_TOKEN` / `RELAY_ADMIN_TOKEN_FILE` | 管理口令（明文或存放它的文件），**必填**；中继只用它算 SHA-256 | — |
| `RELAY_STORAGE` | `oss` / `file` / `memory` | 设了 `RELAY_OSS_BUCKET` 为 `oss`，否则 `file` |
| `RELAY_OSS_BUCKET` / `RELAY_OSS_ENDPOINT` / `RELAY_OSS_PREFIX` | OSS Bucket、endpoint（FC 用内网 `oss-<地域>-internal.aliyuncs.com`）、对象前缀 | 前缀 `flagship-relay/` |
| `RELAY_DATA_DIR` | `file` 存储目录 | `./data` |
| `RELAY_STATIC_DIR` | 手机网页目录 | 同目录 `mobile/`，其次 `../mobile` |
| `RELAY_IGNORE_WAIT` | `1` 忽略 `wait`（立即返回空）；`0` 支持长轮询 | `oss` 存储时为 `1`，其余为 `0` |
| `PORT` / `FC_SERVER_PORT` / `HOST` | 监听端口 / 地址 | FC 为 9000 与 `0.0.0.0`；自建 HTTP 为 8080 与 `127.0.0.1`；配了证书为 8443 与 `0.0.0.0` |
| `RELAY_TLS_CERT` / `RELAY_TLS_KEY` | 证书与私钥路径（直接监听 HTTPS） | 不设则监听 HTTP（放反代后面） |

OSS 凭据**不在配置里**：FC 给函数配 RAM 角色后，运行时会注入 STS 临时凭据（每个请求带 `x-fc-access-key-id` / `x-fc-access-key-secret` / `x-fc-security-token` 头，中继也认 `ALIBABA_CLOUD_*` 环境变量）。凭据只在内存里使用，不写日志、不落盘。

## 方案一：阿里云 FC + OSS（推荐，D-48）

### 0. 你需要准备

- 阿里云账号（实名），开通**函数计算 FC**与**对象存储 OSS**；
- 一个**已在阿里云完成 ICP 备案**的域名：大陆地域的 FC 绑定自定义域名必须备案；FC 默认域名会强制下载网页，手机页面不能用。
  单独使用 FC 能否办理接入备案，请到备案中心确认；不行时需要一个备案服务号（通常来自一台大陆 ECS / 轻量服务器）。
- 本机装好 Node ≥ 20，并能运行 `bash`、`zip`。

### 1. 生成管理口令

```bash
bash relay/gen-admin-token.sh        # 打印一个 43 字符的口令
```

口令只放两个地方：FC 函数的环境变量（下一步）和电脑端「设置 → 手机远程」。不要提交进仓库。

### 2. 建 OSS Bucket

- 私有 Bucket（**不要**公共读），地域与函数相同；
- 记下 Bucket 名和内网 endpoint（形如 `oss-cn-hangzhou-internal.aliyuncs.com`）。

### 3. 建 RAM 角色（函数访问 OSS 用，不放 AccessKey）

控制台 RAM → 角色 → 创建角色，可信实体选「阿里云服务 → 函数计算」。给角色添加下面这条**自定义策略**（只授权该 Bucket 的 `flagship-relay/` 前缀，把 `<BUCKET>` 换成你的 Bucket 名）：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["oss:GetObject", "oss:PutObject", "oss:DeleteObject"],
      "Resource": ["acs:oss:*:*:<BUCKET>/flagship-relay/*"]
    }
  ]
}
```

### 4. 打部署包并创建函数

```bash
bash relay/build-fc-package.sh       # 生成 relay/dist-fc/ 与 relay/flagship-relay.zip（server.mjs + 手机网页 mobile/）
```

在 FC 控制台创建 **Web 函数**（或用 `relay/s.yaml` + Serverless Devs，字段以官方文档为准）：

| 项 | 值 |
|---|---|
| 地域 | 与 Bucket 相同（大陆） |
| 运行环境 | 自定义运行时 / Node.js 20 |
| 代码 | 上传 `flagship-relay.zip` |
| 启动命令 | `node server.mjs`（`package.json` 里 `npm start` 同效） |
| 监听端口 | `9000`（中继读 `FC_SERVER_PORT`，没有就 9000） |
| 规格 | 最小档（如 0.05 vCPU / 128MB，以控制台可选为准） |
| 实例并发 | 约 20 |
| **最大实例数** | **1**（必须：限流计数与出队加锁在进程内完成） |
| 执行角色 | 第 3 步建的 RAM 角色 |
| 触发器 | HTTP 触发器，认证方式「无需认证」（中继自己做 Bearer 鉴权），方法 GET / POST / PUT / DELETE |

环境变量（在 FC 控制台配置，不进仓库）：

```
RELAY_STORAGE=oss
RELAY_OSS_BUCKET=<你的 Bucket>
RELAY_OSS_ENDPOINT=oss-<地域>-internal.aliyuncs.com
RELAY_OSS_PREFIX=flagship-relay/
RELAY_ADMIN_TOKEN=<第 1 步的口令>
```

FC 部署下 `GET .../commands?wait=` 的 `wait` 被忽略，立即返回空列表；电脑端发现"3 秒内返回空"就隔 10 秒再拉，不需要改。

### 5. 绑定自定义域名与 HTTPS

1. FC 控制台 → 域名管理 → 添加自定义域名（已备案），协议选 HTTPS，路由 `/*` 指向上面的函数；
2. DNS 把域名 CNAME 到 FC 给出的地址；
3. 证书：阿里云免费 DV 证书，或 Let's Encrypt（DNS-01）申请后上传到该自定义域名。

### 6. 验证

```bash
curl -i https://<你的域名>/healthz           # 200 {"ok":true}
curl -I https://<你的域名>/m/                # 200，带 content-security-policy 等头
```

手机网页地址就是 `https://<你的域名>/m/`。然后在电脑端「设置 → 手机远程」填中继地址（`https://<你的域名>`）和管理口令，点「配对新手机」，用手机扫码。

### 7. 证书续期（可选脚本）

免费证书约 90 天有效。`relay/renew-cert.sh` 在**你自己的电脑上**运行：acme.sh DNS-01 申请 / 续期，再用阿里云 CLI 更新 FC 自定义域名的证书。

```bash
export Ali_Key=<RAM 子账号 AccessKeyId> Ali_Secret=<AccessKeySecret>   # 只在当前 shell，不写进文件
bash relay/renew-cert.sh <你的域名> cn-hangzhou
```

这个 RAM 子账号只授予云解析 DNS 的 TXT 记录增删、FC 自定义域名更新两类权限；AK 只在你本机，**不要进仓库**。脚本里的 aliyun CLI 调用若与你装的版本参数不一致，先看 `aliyun fc UpdateCustomDomain --help`。

### 费用（TK-269 估算，单价以控制台为准）

约 8 元 / 月（FC 每小时最低 0.01 元，合计约 7.2 元；OSS 请求约 0.5 元；流量在 CDT 免费额度内），另加域名费用。

## 方案二：自建服务器（file 存储 + systemd，备选）

适合已有一台带公网 IP 的服务器。端口用 **8443 等非 80/443 端口**可免备案。

```bash
# 1. 拷贝：整个 relay/ 到 /opt/flagship-relay/，手机网页放到 /opt/flagship-relay/mobile/
sudo mkdir -p /opt/flagship-relay /var/lib/flagship-relay /etc/flagship-relay
sudo cp relay/server.mjs relay/package.json /opt/flagship-relay/ && sudo cp -R mobile /opt/flagship-relay/mobile
sudo useradd --system --home /var/lib/flagship-relay --shell /usr/sbin/nologin flagship-relay
sudo chown -R flagship-relay: /var/lib/flagship-relay

# 2. 管理口令（600 权限文件）
sudo bash relay/gen-admin-token.sh /etc/flagship-relay/admin-token
sudo chown flagship-relay: /etc/flagship-relay/admin-token

# 3. 证书：Let's Encrypt DNS-01（不需要 80/443 端口），得到 fullchain.pem / privkey.pem 放进 /etc/flagship-relay/
#    acme.sh --issue --dns dns_ali -d relay.example.com   （其他 DNS 服务商换对应插件）

# 4. systemd
sudo cp relay/flagship-relay.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now flagship-relay
sudo systemctl status flagship-relay
```

- `file` 存储把通道、快照、指令写在 `RELAY_DATA_DIR`（单文件原子写，权限 600）。
- 自建服务器支持**长轮询**（`wait=25`），电脑端会立即发起下一次拉取。
- 想放在 nginx / Caddy 反代后面：去掉 `RELAY_TLS_*`，设 `HOST=127.0.0.1 PORT=8080`，由反代终结 HTTPS；反代需把 `Authorization` 头原样转发，并把读超时放宽到 ≥ 35 秒。
- 防火墙放行 8443/tcp；国内服务器的 80/443 端口要求备案，8443 不要求（以服务商当前政策为准）。

## 接口（与 mobile.md 第 6 节一致）

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `POST /v1/channels` | 管理口令 | 登记 `{channelId, deskTokenHash, phoneTokenHash}`（SHA-256 十六进制）|
| `DELETE /v1/channels/:id` | deskToken | 撤销，删除通道全部数据 |
| `PUT /v1/channels/:id/snapshot` | deskToken | 保存最新快照，≤ 512KB |
| `GET /v1/channels/:id/snapshot` | phoneToken | `{ msg, receivedAt, now }` |
| `POST /v1/channels/:id/commands` | phoneToken | 指令入队，≤ 16KB；队列 ≤ 50 条（满了 429）；每条保留 10 分钟 |
| `GET /v1/channels/:id/commands?wait=<秒>` | deskToken | `{ commands: [...] }`，取出即出队 |
| `GET /m/*` | 无 | 手机网页静态文件 |
| `GET /healthz` | 无 | 存活检查 |

限流：每个通道每分钟 60 次，管理接口每分钟 5 次（含口令错误的尝试，防暴力猜测）；超出返回 429。实例回收后计数清零，可以接受。
日志只有 `方法 路径 状态码 耗时`，路径里的通道 id 打码，不记正文、token、查询串。

## 安全说明

- 中继只存 token 的 SHA-256，比较用常量时间；快照与指令都是 AES-256-GCM 密文，中继没有密钥。
- 管理口令泄露只会让别人能在你的中继上**登记通道**（占用存储），读不到任何已有通道的数据；换口令后重新配对即可。
- 响应头：`Content-Security-Policy: default-src 'self'`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`。
- OSS 对象 key 里有通道 id；Bucket 必须保持私有，并且只授权给函数角色。

## 测试

`tests/relay.test.ts`、`tests/relayOss.test.ts`（仓库根目录 `volta run yarn test`）：本机回环 HTTP + 注入时钟，覆盖鉴权、大小上限、队列上限与 TTL、长轮询、限流、日志、静态文件、持久化（重启不丢）、并发出队不重复、OSS 签名（mock）。
