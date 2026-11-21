#!/usr/bin/env bash
# 证书续期（可选，在你自己的电脑上运行）：acme.sh DNS-01 申请 / 续期 Let's Encrypt 证书，再用阿里云 CLI 更新 FC 自定义域名上的证书。
# 兼容 macOS 自带 bash 3.2。
#
# 前置（都在你本机，凭据不进仓库）：
#   1. 安装 acme.sh（https://github.com/acmesh-official/acme.sh）与阿里云 CLI（aliyun），`aliyun configure` 配好 RAM 子账号 AK；
#   2. 该 RAM 子账号只授予：云解析 DNS 的 TXT 记录增删（供 DNS-01）+ FC 自定义域名更新（fc:UpdateCustomDomain）；
#   3. 环境变量 Ali_Key / Ali_Secret 给 acme.sh 的 dns_ali 插件用（同一个子账号的 AK 即可，只在当前 shell 里 export，不写进文件）。
#
# 用法：bash renew-cert.sh <域名> <FC 地域，如 cn-hangzhou>
# 说明：免费证书约 90 天有效，建议到期前 30 天内运行；电脑端设置页「手机远程」也会提示证书到期。
set -eu

domain="${1:-}"
region="${2:-}"
if [ -z "$domain" ] || [ -z "$region" ]; then
  echo "用法：bash renew-cert.sh <域名> <FC 地域>" >&2
  exit 2
fi
for cmd in acme.sh aliyun; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "缺少命令：$cmd" >&2; exit 1; }
done
: "${Ali_Key:?请先 export Ali_Key（RAM 子账号 AccessKeyId）}"
: "${Ali_Secret:?请先 export Ali_Secret（RAM 子账号 AccessKeySecret）}"

acme.sh --issue --dns dns_ali -d "$domain" --server letsencrypt || rc=$?
# acme.sh 在"未到续期时间"时返回 2，不算失败
if [ "${rc:-0}" -ne 0 ] && [ "${rc:-0}" -ne 2 ]; then
  echo "证书申请 / 续期失败（acme.sh 退出码 ${rc:-0}）" >&2
  exit 1
fi

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
acme.sh --install-cert -d "$domain" --fullchain-file "$dir/fullchain.pem" --key-file "$dir/privkey.pem"

# 更新 FC 自定义域名的 HTTPS 证书（API：UpdateCustomDomain 的 certConfig）。
# 不同版本的 aliyun CLI 参数写法略有差异，不确定时先看 `aliyun fc UpdateCustomDomain --help`。
cert_name="flagship-relay-$(date +%Y%m%d)"
body="$(printf '{"certConfig":{"certName":"%s","certificate":%s,"privateKey":%s}}' \
  "$cert_name" \
  "$(python3 -c 'import json,sys;print(json.dumps(open(sys.argv[1]).read()))' "$dir/fullchain.pem")" \
  "$(python3 -c 'import json,sys;print(json.dumps(open(sys.argv[1]).read()))' "$dir/privkey.pem")")"
aliyun fc UpdateCustomDomain --region "$region" --domainName "$domain" --body "$body" >/dev/null
echo "已更新 ${domain} 的证书（${cert_name}）"
