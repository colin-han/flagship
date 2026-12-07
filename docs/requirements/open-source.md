# 面向开源（D-1 2026-12-07 决定，D-78 定稿）

## 目标
让陌生人从 GitHub 克隆仓库后，**能看懂项目是什么、能在自己的 Mac 上构建运行、知道怎么贡献**。

## 现状（2026-12-07，develop @ dc536b2）
- `README.md` 只有中文；没有 LICENSE、CONTRIBUTING、`.github/`（无 issue / PR 模板）。
- 仓库里有几处作者本机的绝对路径（含用户名）：`tests/main/session/contextUsage.test.ts` 一处测试数据、`docs/superpowers/` 下 MVP0 早期设计稿与笔记若干处。
- 开发与发布流程依赖作者本机环境：`volta run yarn`、发布脚本推送到维护者的 remote、签名证书在本机（缺证书时回退 ad-hoc）、敏感词清单在仓库外。

## 决定
| 项 | 决定 |
|---|---|
| 许可证 | **MIT**。`LICENSE` 版权行写 `Copyright (c) 2026 Flagship contributors`（维护者可改为本人署名）；`package.json` 加 `"license": "MIT"` |
| README | **中文为主** `README.md` + 英文 `README.en.md`，两者顶部互相链接；补许可证、从源码构建运行、环境要求与已知限制 |
| 贡献指南 | `CONTRIBUTING.md`（中文为主，可附英文摘要）：开发环境、检查命令（`yarn lint / typecheck / test / e2e`，Volta 可选）、提交规范、公开仓库规则摘要；`.github/` 下 issue 模板（bug / feature）与 PR 模板 |
| 行为准则 | 加 `CODE_OF_CONDUCT.md`（Contributor Covenant 2.1） |
| 安全披露 | 加 `SECURITY.md`：**只通过 GitHub 私密安全公告（Security Advisories）报告**，不公开邮箱；行为准则的联系方式同样指向 GitHub（不留邮箱） |
| CI | **先不加**（用户决定）。以后需要时另开讨论 |
| 本机假设 | 清理本机绝对路径（改为 `/repo`、`~/projects/demo` 之类占位）；排查代码与脚本里对作者环境的硬编码，陌生环境 `yarn install && yarn dev` 能跑起来；Volta 不是必需；`release.sh` 与签名在文档中标为维护者专用并说明缺证书时的行为 |

## 不在范围内
- 界面多语言（i18n）：单独立项。
- Apple 公证 / 分发安装包（P-5 已归档）。
- CI（本次不做）。

## 落地任务
- 许可证与社区文件：LICENSE、package.json、CONTRIBUTING、CODE_OF_CONDUCT、SECURITY、issue / PR 模板
- README.en.md 与中文 README 补充
- 去掉本机路径与环境假设（排查 + 清理 + 干净环境验证）
