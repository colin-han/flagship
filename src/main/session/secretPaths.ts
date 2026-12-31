/**
 * 只读 agent 读不到的文件（docs/requirements/readonly-agents.md §4）：密钥与凭据，不分大小写。
 * 同一份清单用在四处：内置 Read / Grep / Glob 的拒绝规则（oneShotClaude.ts）、给审查与验证的改动、调研的 git 工具、脚本沙箱。
 */

/** 任意一级目录或文件名命中就算；`*` 匹配不含 `/` 的任意字符 */
const NAMES = ['.env*', 'secrets.json', '.mcp.json', '.netrc', '.npmrc', '.yarnrc.yml', '.pypirc', '.git-credentials', '.ssh', '.aws', '.gnupg', 'credentials.json', '.credentials.json', 'settings.local.json', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keychain', '*.keychain-db'] as const

const source = (glob: string): string =>
  glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')

const RE = new RegExp(`(?:^|/)(?:${NAMES.map(source).join('|')})(?:/|$)`, 'i')

/** 路径或参数里不该有控制字符（换行、空字符等） */
export const hasControlChar = (s: string): boolean => [...s].some((c) => c < ' ')

export const isSecretPath = (path: string): boolean => RE.test(path)

/** 内置读文件工具的拒绝规则（`permissions.deny`）。 */
export const secretDenyRules = (): string[] => [...NAMES, '.git'].flatMap((n) => [`Read(**/${n})`, `Read(**/${n}/**)`])

/** 沙箱配置用的正则（SBPL 没有忽略大小写的写法，逐个字母展开）。 */
export const secretSandboxRegexes = (): string[] => [...NAMES, '.git'].map((n) => `/${source(n).replace(/\[\^\/\]\*|[a-z]/g, (m) => (m.length > 1 ? m : `[${m}${m.toUpperCase()}]`))}(/|$)`)
