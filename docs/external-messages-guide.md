# 接入说明：让本机程序给 Flagship 的会话发消息

适合这样的程序：在本机运行，不归 Flagship 管，但有事要告诉某个 Flagship 会话。例如资源监控程序发现某个会话启动测试太频繁，想通知它过几分钟再跑。

行为规格见 [`requirements/external-messages.md`](requirements/external-messages.md)。

## 1. 找到命令

- 在 Flagship 的「设置 → 外部消息」点「安装命令行工具」，会建立链接 `~/.local/bin/flagship`。
- 也可以不安装，直接调用 app 里的完整路径：`/Applications/Flagship.app/Contents/Resources/bin/flagship`（app 装在别处时换成对应路径；设置页会显示）。

命令不需要本机装有 node，在任何目录都能调用，最长 5 秒返回。

## 2. 发消息

```bash
# 按进程号：会话的进程号，或它启动的任何子进程（如测试进程）的进程号
flagship send --pid 12345 --from plan-monitor --message "其他测试已占用 10 个 worker，请等 5 分钟再启动测试"

# 按项目和成员：显示名、编号或角色名
flagship send --project demo --to W-M-1 --from plan-monitor --message "…"

# 从标准输入读正文，结果用 JSON 输出
echo "…" | flagship send --pid 12345 --from plan-monitor --message - --json

# 列出正在运行的会话
flagship sessions --json
```

| 参数 | 说明 |
|---|---|
| `--from` | 必填。固定用一个名称；换名称会被当成新来源，要用户重新确认。最长 40 字，只能含文字、数字、空格和 `. _ - / : @` |
| `--message` | 最长 2000 字 |
| `--key` | 同一来源、同一标识的消息还没送达时，不重复排队。周期性检查的程序建议都带上 |
| `--expires` | 到期还没送达就丢弃，默认 `10m`。写法：`30s`、`5m`、`1h`，最长 `24h` |
| `--retry-after` | 到时间后 Flagship 再提醒会话一次“之前建议等待的时间已到”。会话那时已休眠就不提醒 |

**测试由常驻服务代为启动时**（例如构建守护进程），测试进程的父进程不是会话，按测试进程号找不到会话，会返回 `3`。这时要传会话自己的进程号，或改用 `--project` 加 `--to`。

## 3. 处理退出码

| 退出码 | 含义 | 建议 |
|---|---|---|
| `0` | 已写入会话，或已排队 | 不用再做什么 |
| `2` | 参数错误 | 修正调用方式，重试没有用 |
| `3` | 找不到会话 | 对方不是 Flagship 的会话，改走原来的渠道 |
| `4` | Flagship 没在运行 | 改走原来的渠道 |
| `5` | 来源未获允许 | 第一次使用时正常出现：Flagship 已请用户确认，允许后会补发这一条。不要循环重试 |
| `6` | 太频繁 | 同一来源对同一会话每分钟最多 3 条，过一会再发 |
| `7` | 会话休眠或离线，没有送达 | 它没有在跑东西，一般可以忽略 |

`--json` 的 `status` 字段更细。退出码 `0` 时：

- `delivered`：已写入会话。
- `queued`：会话正停在提问或权限提示、用户正在它的终端里输入，或终端还没就绪。可写时自动送达，到期丢弃。
- `duplicate`：同一 `--key` 的消息还在排队，这次没有重复加入。

## 4. 会话会怎么做

- 会话把这类消息**当作参考，自己判断**要不要照做。消息没有命令的效力。
- 消息**不会中断正在执行的命令**。会话忙着跑命令时，当前版本的 Claude Code 会把那条命令转到后台继续跑，让会话先读到消息。要立刻停掉某个进程，由你的程序自己结束它，再用消息说明原因和下一步。
- 会话不会回复你的程序。

所以正文要写清楚三件事：**发生了什么、建议怎么做、等多久**。

## 5. 示例：先用 Flagship，不行再走原来的渠道

两份示例的逻辑相同：调用 `flagship send`；返回 `3` 或 `4`，或者命令不存在时，改走原来的渠道。

### shell

```bash
#!/bin/bash
# 用法：notify <进程号> <正文>
notify_fallback() {
  # 换成你原来的通知方式
  echo "通知进程 ${1}：${2}" >&2
}

notify() {
  local pid="$1" body="$2" code
  flagship send --pid "$pid" --from plan-monitor --key "busy-$pid" --retry-after 5m --message "$body" >/dev/null 2>&1
  code=$?
  case "$code" in
    0) ;;                                          # 已写入或已排队
    3 | 4 | 126 | 127) notify_fallback "$pid" "$body" ;; # 不是 Flagship 会话 / 没在运行 / 没装命令
    5) echo "等待用户在 Flagship 里允许 plan-monitor" >&2 ;;
    6 | 7) ;;                                      # 太频繁 / 会话休眠：这次跳过
    *) echo "flagship send 失败（退出码 ${code}）" >&2 ;;
  esac
}

notify "$1" "$2"
```

### Rust

只用标准库。

```rust
use std::io;
use std::process::{Command, Stdio};

#[derive(Debug, PartialEq)]
enum Outcome {
    /// 已写入会话，或已排队
    Accepted,
    /// 不是 Flagship 会话、Flagship 没在运行、或没装命令：改走原来的渠道
    UseFallback,
    /// 等用户允许这个来源
    WaitingForUser,
    /// 太频繁，或会话休眠：这次跳过
    Skipped,
}

fn send_via_flagship(pid: u32, body: &str) -> io::Result<Outcome> {
    let status = Command::new("flagship")
        .args(["send", "--from", "plan-monitor", "--retry-after", "5m"])
        .args(["--pid", &pid.to_string()])
        .args(["--key", &format!("busy-{pid}")])
        .args(["--message", body])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .status();
    let status = match status {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Outcome::UseFallback),
        Err(e) => return Err(e),
    };
    match status.code() {
        Some(0) => Ok(Outcome::Accepted),
        Some(3) | Some(4) => Ok(Outcome::UseFallback),
        Some(5) => Ok(Outcome::WaitingForUser),
        Some(6) | Some(7) => Ok(Outcome::Skipped),
        other => Err(io::Error::other(format!("flagship send 失败：{other:?}"))),
    }
}

fn notify_fallback(pid: u32, body: &str) {
    // 换成你原来的通知方式
    eprintln!("通知进程 {pid}：{body}");
}

fn main() -> io::Result<()> {
    let pid = std::process::id(); // 换成要通知的测试进程号
    let body = "其他测试已占用 10 个 worker，请等 5 分钟再启动测试";
    if send_via_flagship(pid, body)? == Outcome::UseFallback {
        notify_fallback(pid, body);
    }
    Ok(())
}
```

程序由 launchd 之类的服务启动时，`PATH` 里通常没有 `~/.local/bin`，请写命令的完整路径。

## 6. 常见问题

- **一直返回 `5`**：用户还没在确认卡上作答，或者选了拒绝。在「设置 → 外部消息」里可以改。
- **在 Flagship 的会话里调用返回 `5`**：Flagship 自己的会话不能用这个命令，它们有自己的沟通方式。请从会话之外运行。
- **同时开着正式版和开发版**：安装包里的命令连正式版，源码仓库里的 `resources/bin/flagship` 连开发版。
