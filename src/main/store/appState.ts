import { readFile } from 'node:fs/promises'

/** state.json：应用退出时需要恢复的窗口状态。 */
export interface AppState {
  /** 当前各窗口打开的项目（按窗口绑定顺序，不重复）。 */
  openProjects: string[]
  /** 最近一次打开的项目；所有窗口都关闭后下次启动用它恢复一个窗口。 */
  lastProject?: string
}

/** 解析 state.json 内容；兼容旧格式 `{ lastProject }`（视为只打开了这一个项目）。 */
export function parseAppState(raw: unknown): AppState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { openProjects: [] }
  const { openProjects, lastProject } = raw as Record<string, unknown>
  const last = typeof lastProject === 'string' && lastProject !== '' ? lastProject : undefined
  if (Array.isArray(openProjects)) {
    const slugs = [...new Set(openProjects.filter((s): s is string => typeof s === 'string' && s !== ''))]
    return { openProjects: slugs, lastProject: last }
  }
  return { openProjects: last ? [last] : [], lastProject: last }
}

export function serializeAppState(state: AppState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

/** 读取 state.json；文件不存在返回空状态，其他错误（含 JSON 损坏）向上抛出。 */
export async function loadAppState(file: string): Promise<AppState> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { openProjects: [] }
    throw e
  }
  return parseAppState(JSON.parse(text))
}
