import { join } from 'node:path'

export interface AppPaths {
  dataDir: string
  isDev: boolean
  mcpPort: number
  sessionName(slug: string, role: string): string
  /** agent 自己 worktree 的分支名；前缀与会话名前缀一致（dev：`<slug>-dev/<role>`），使 dev/prod 不共用分支。 */
  worktreeBranch(slug: string, role: string): string
  projectDir(slug: string): string
}

export interface ResolveAppPathsOptions {
  appDataDir: string
  isPackaged: boolean
  settings?: { mcpPort?: number }
}

const PROD_MCP_PORT = 47821
const DEV_MCP_PORT = 47822

/** 纯函数：dev（未打包）与 prod 使用互相隔离的数据目录、MCP 端口与会话名。 */
export function resolveAppPaths(opts: ResolveAppPathsOptions): AppPaths {
  const isDev = !opts.isPackaged
  const dataDir = join(opts.appDataDir, isDev ? 'Flagship-dev' : 'Flagship')
  return {
    dataDir,
    isDev,
    mcpPort: opts.settings?.mcpPort ?? (isDev ? DEV_MCP_PORT : PROD_MCP_PORT),
    sessionName: (slug, role) => (isDev ? `${slug}-dev-${role}` : `${slug}-${role}`),
    worktreeBranch: (slug, role) => (isDev ? `${slug}-dev/${role}` : `${slug}/${role}`),
    projectDir: (slug) => join(dataDir, 'projects', slug)
  }
}
