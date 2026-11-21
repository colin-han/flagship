# 代码签名与 macOS 隐私授权

## 问题

macOS 隐私授权（TCC：网络卷、文稿、桌面、完全磁盘访问等）按应用的**代码签名 designated requirement** 记录。
ad-hoc 签名的 requirement 只有 `cdhash`，每次构建都变；自动更新每次都重新构建安装，所以每次升级后之前点过的"允许"全部失效，
于是反复弹出 "Flagship.app would like to access files on a network volume"。

Flagship 启动的 agent 会话、git 等子进程访问受保护位置时，授权的"责任进程"同样算在 Flagship 头上。

## 方案：固定本机自签名证书

构建时（`electron-builder` 的 `afterPack` 钩子 → `scripts/sign-mac.sh`）用同一张证书签名，
designated requirement 变为 `identifier "<appId>" and certificate leaf = H"…"`，跨版本稳定；
签名 Identifier 等于 appId（正式版 `com.flagship.app`，dev 版 `com.flagship.app.dev`，授权互相独立）。

### 一次性设置

```bash
bash scripts/setup-signing.sh
```

- 在登录钥匙串创建证书 `Flagship Local Signing`，已存在则跳过，不需要 sudo；
- 自签名证书必须设为"代码签名受信任"，codesign 才肯使用：脚本会执行 `security add-trusted-cert`，macOS 弹一次密码确认；
- 首次签名时钥匙串若提示访问私钥，点"始终允许"。

### 签名身份选择顺序（TK-261，D-47）

`scripts/sign-mac.sh` 按下列顺序选身份，运行时从钥匙串查找，仓库里不写死任何个人证书名称 / Team ID：

1. 环境变量 `FLAGSHIP_SIGN_IDENTITY`（SHA-1 或证书名）手动指定；找不到时警告并继续往下；
2. 钥匙串里**有效的** `Apple Development:` 身份（`security find-identity -v -p codesigning`）；多个取第一个，用 SHA-1 指定以避免同名歧义；
3. 自签名证书 `Flagship Local Signing`；
4. ad-hoc（警告）。

**为什么优先 Apple Development**：自签名证书没有 Team ID（`codesign -dv` 显示 `TeamIdentifier=not set`），钥匙串里
`flagship Safe Storage` 的分区列表（partition_id）只能记 `cdhash:…`，每次发布 cdhash 都变，更新后启动要重新输入钥匙串密码。
Apple Development 证书带 Team ID，分区固定为 `teamid:<TeamID>`，用户点一次“始终允许”后，之后的更新不再弹窗。
日志会写用了哪个身份（证书通用名称）和签名后的 `TeamIdentifier`；没有 Team ID 时额外提示。

### 回退与覆盖

- 找不到可用身份（或签名失败）时构建**不失败**：回退为 ad-hoc 签名（Identifier 仍设为 appId），并在日志里警告；
- `FLAGSHIP_SIGN_IDENTITY=<SHA-1 或证书名>` 手动指定身份；`FLAGSHIP_SIGN_KEYCHAIN=<钥匙串>` 指定钥匙串；`FLAGSHIP_SIGN_DISABLE=1` 跳过签名。

### 验证

```bash
codesign -d -r- /Applications/Flagship.app     # 不应含 cdhash，且升级前后一致
codesign -dv /Applications/Flagship.app 2>&1 | grep -E 'Identifier|Authority'   # = com.flagship.app；用 Apple Development 签名时 TeamIdentifier 应有值
```

## 授权方法

签名稳定后，在 **系统设置 → 隐私与安全性 → 文件与文件夹 / 完全磁盘访问** 给 Flagship 授权一次即可长期有效
（从旧的 ad-hoc 版本升级后需要重新授权这一次）。

公司 Mac 由 Jamf 管理时，可请 IT 下发 PPPC 配置描述文件预授权（如 `SystemPolicyNetworkVolumes`），
以 `identifier "com.flagship.app" and certificate leaf = H"<证书 SHA-1>"` 作为代码要求。
**PPPC 要求签名稳定，所以必须先完成上面的证书设置。** 注意各台机器自己创建的证书 SHA-1 不同，需分别配置。

## 查明是哪个路径触发了弹窗

弹窗出现后立刻运行：

```bash
log show --predicate 'process == "tccd"' --last 10m | grep -i -E "flagship|NetworkVolumes|kTCCService"
```

输出里的 `service`（如 `kTCCServiceSystemPolicyNetworkVolumes`）、`client`（谁请求）与 `responsible`（责任进程）
可确定是 Flagship 自身还是它的哪个子进程；再结合当时 agent 在做什么确定路径。
若是不必要的访问（例如某工具扫描 `/Volumes`），另建任务消除。
