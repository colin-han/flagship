import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { parseDoc } from '../store/markdownDoc'
import type { SkillEntry } from '../../shared/skills'

/**
 * 扫描主入口 `/` 可用的 skill（TK-337，D-63）。只读文件，不执行任何东西；单个文件解析失败跳过并记日志。
 * - 项目级（主工作分支的 worktree，即主工作目录）：`.claude/skills/<名>/SKILL.md`、`.claude/commands/` 下的 .md（子目录映射为 `dir:name`）、`.agents/skills/<名>/SKILL.md`；
 * - 用户级：`~/.claude/skills`、`~/.claude/commands`、`~/.agents/skills`，规则同上；
 * - 插件：`~/.claude/settings.json` 的 enabledPlugins + `~/.claude/plugins/installed_plugins.json` 的安装路径，扫描其 `skills/<名>/SKILL.md` 与 `commands/` 下的 .md，名字 `插件名:skill`；Flagship 给会话禁用的插件不列出。
 * 同名优先级：项目 > 用户；同级同名 `.claude` 优先于 `.agents`。插件带前缀，不与前两类冲突。
 */

export interface ScanDeps {
  /** 项目的仓库目录：只用来匹配 Claude Code 登记的项目级插件安装（`projectPath`），不在这里读工作区文件 */
  repoPath: string
  /**
   * 扫描项目级 skill 的目录 = 主工作目录（检出主工作分支的目录，本机看板 TK-48）：项目级 skill 是主工作分支上的文件，
   * 仓库目录检出的可能是别的分支。不给 = 用 repoPath（项目创建等还没有主工作目录的场合）；null = 主工作目录还没创建，不扫项目级。
   */
  projectDir?: string | null
  /** 默认 os.homedir() */
  home?: string
  /** Flagship 禁用的插件全名（`name@marketplace`，settings.disabledSessionPlugins 的生效值） */
  disabledPlugins: readonly string[]
  log?: (msg: string) => void
}

interface Meta {
  name?: unknown
  description?: unknown
  'argument-hint'?: unknown
  'user-invocable'?: unknown
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : undefined)

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

async function entriesOf(dir: string): Promise<{ name: string; isDir: boolean }[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).map((d) => ({ name: d.name, isDir: d.isDirectory() || d.isSymbolicLink() }))
  } catch {
    return []
  }
}

/** forceName：命令（commands/）的名字只由文件路径决定，不看 frontmatter 的 name。 */
async function parseFile(file: string, fallbackName: string, source: string, prefix: string, log: (m: string) => void, forceName = false): Promise<SkillEntry | null> {
  try {
    const { meta, body } = parseDoc<Meta>(await readFile(file, 'utf8'))
    if (meta['user-invocable'] === false || meta['user-invocable'] === 'false') return null
    const bare = forceName ? fallbackName : (str(meta.name) ?? fallbackName)
    const hint = str(meta['argument-hint'])
    // 没有 description 时 Claude Code 取正文第一行
    const description = str(meta.description) ?? (body.split('\n').find((l) => l.trim() !== '' && !l.startsWith('#'))?.trim() ?? '')
    return { name: `${prefix}${bare}`, description, ...(hint ? { argumentHint: hint } : {}), source }
  } catch (e) {
    log(`[skills] 解析 ${file} 失败，已跳过：${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

/** `<dir>/<名>/SKILL.md` */
async function skillDirs(dir: string, source: string, prefix: string, log: (m: string) => void): Promise<SkillEntry[]> {
  const out: SkillEntry[] = []
  for (const e of await entriesOf(dir)) {
    if (!e.isDir) continue
    const s = await parseFile(join(dir, e.name, 'SKILL.md'), e.name, source, prefix, log).catch(() => null)
    if (s) out.push(s)
  }
  return out
}

/** `<root>` 下的 .md 命令：子目录映射为 `dir:name`（Claude Code 规则）；recursive=false 时只扫一层（插件 commands）。 */
async function commandFiles(root: string, source: string, prefix: string, log: (m: string) => void, recursive = true): Promise<SkillEntry[]> {
  const out: SkillEntry[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const e of await entriesOf(dir)) {
      const full = join(dir, e.name)
      if (e.isDir) {
        if (recursive) await walk(full)
        continue
      }
      if (!e.name.endsWith('.md')) continue
      const rel = relative(root, full).slice(0, -3).split(sep)
      const s = await parseFile(full, rel.join(':'), source, prefix, log, true)
      if (s) out.push(s)
    }
  }
  await walk(root)
  return out
}

/** `~/.claude/settings.json` 的启用插件 → 安装路径。 */
async function enabledPluginRoots(home: string, disabled: readonly string[], repoPath: string): Promise<{ plugin: string; id: string; root: string }[]> {
  const settings = (await readJson(join(home, '.claude', 'settings.json'))) as { enabledPlugins?: Record<string, unknown> } | undefined
  const installed = (await readJson(join(home, '.claude', 'plugins', 'installed_plugins.json'))) as { plugins?: Record<string, { scope?: string; projectPath?: string; installPath?: string; lastUpdated?: string }[]> } | undefined
  const out: { plugin: string; id: string; root: string }[] = []
  for (const [id, on] of Object.entries(settings?.enabledPlugins ?? {})) {
    if (on !== true || disabled.includes(id)) continue
    // 用户级安装，或安装在本项目目录下的项目级安装；取最近更新的一份
    const cands = (installed?.plugins?.[id] ?? []).filter((x) => x.installPath && (x.scope !== 'project' || x.projectPath === repoPath))
    cands.sort((a, b) => (b.lastUpdated ?? '').localeCompare(a.lastUpdated ?? ''))
    const root = cands[0]?.installPath
    if (root) out.push({ plugin: id.split('@')[0] as string, id, root })
  }
  return out
}

export async function scanSkills(deps: ScanDeps): Promise<SkillEntry[]> {
  const home = deps.home ?? homedir()
  const log = deps.log ?? (() => undefined)
  const byName = new Map<string, SkillEntry>()
  const add = (list: SkillEntry[]): void => {
    for (const s of list) if (!byName.has(s.name)) byName.set(s.name, s)
  }
  // 先加的优先：项目（.claude 在前）> 用户（.claude 在前）
  const projectDir = deps.projectDir === undefined ? deps.repoPath : deps.projectDir
  const bases: Array<readonly [string, string]> = [...(projectDir === null ? [] : [[projectDir, '项目'] as const]), [home, '用户'] as const]
  for (const [base, label] of bases) {
    add(await skillDirs(join(base, '.claude', 'skills'), label, '', log))
    add(await commandFiles(join(base, '.claude', 'commands'), label, '', log))
    add(await skillDirs(join(base, '.agents', 'skills'), label, '', log))
  }
  const local = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  const plugins: SkillEntry[] = []
  for (const p of await enabledPluginRoots(home, deps.disabledPlugins, deps.repoPath)) {
    const pre = `${p.plugin}:`
    plugins.push(...(await skillDirs(join(p.root, 'skills'), p.plugin, pre, log)), ...(await commandFiles(join(p.root, 'commands'), p.plugin, pre, log, false)))
  }
  const seen = new Set(local.map((s) => s.name))
  return [...local, ...plugins.filter((s) => !seen.has(s.name)).sort((a, b) => a.name.localeCompare(b.name))]
}

/** 扫描结果缓存（约 30 秒，按调用方给的键）；now 可注入。 */
export class SkillCache {
  private readonly cache = new Map<string, { at: number; value: SkillEntry[] }>()
  constructor(
    private readonly scan: (repoPath: string) => Promise<SkillEntry[]>,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 30_000
  ) {}

  async list(repoPath: string): Promise<SkillEntry[]> {
    const hit = this.cache.get(repoPath)
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value
    const value = await this.scan(repoPath)
    this.cache.set(repoPath, { at: this.now(), value })
    return value
  }
}
