import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanSkills, SkillCache } from '../../../src/main/skills/scanSkills'
import { manualClock } from '../../helpers/clock'

let root: string
let home: string
let repo: string

const put = async (file: string, text: string): Promise<void> => {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}
const skill = (name: string | undefined, desc: string, extra = ''): string => `---\n${name ? `name: ${name}\n` : ''}description: ${desc}\n${extra}---\n正文\n`

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'flagship-skills-'))
  home = join(root, 'home')
  repo = join(root, 'repo')
  await mkdir(home, { recursive: true })
  await mkdir(repo, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const scan = (disabled: string[] = []) => scanSkills({ repoPath: repo, home, disabledPlugins: disabled })

describe('scanSkills：四类来源', () => {
  it('项目级 skill / command、用户级 skill、.agents skill、插件 skill 与 command', async () => {
    await put(join(repo, '.claude/skills/deploy/SKILL.md'), skill('deploy', '部署', 'argument-hint: "[环境]"\n'))
    await put(join(repo, '.claude/commands/fix/issue.md'), '---\ndescription: 修 issue\nargument-hint: <编号>\n---\n')
    await put(join(repo, '.agents/skills/grill/SKILL.md'), skill('grill', '拷问'))
    await put(join(home, '.claude/skills/review/SKILL.md'), skill('review', '审查'))
    await put(join(home, '.agents/skills/twg/SKILL.md'), skill('twg', 'TWG'))
    await put(join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'sp@mk': true, 'off@mk': false, 'dis@mk': true } }))
    const mk = (n: string): string => join(root, 'plugins', n)
    await put(
      join(home, '.claude/plugins/installed_plugins.json'),
      JSON.stringify({ plugins: { 'sp@mk': [{ scope: 'user', installPath: mk('sp') }], 'off@mk': [{ scope: 'user', installPath: mk('off') }], 'dis@mk': [{ scope: 'user', installPath: mk('dis') }] } })
    )
    await put(join(mk('sp'), 'skills/brainstorm/SKILL.md'), skill('brainstorm', '头脑风暴'))
    await put(join(mk('sp'), 'commands/hello.md'), '---\ndescription: 打招呼\n---\n')
    await put(join(mk('off'), 'skills/x/SKILL.md'), skill('x', 'x'))
    await put(join(mk('dis'), 'skills/y/SKILL.md'), skill('y', 'y'))

    const all = await scan(['dis@mk'])
    const byName = Object.fromEntries(all.map((s) => [s.name, s]))
    expect(byName['deploy']).toMatchObject({ source: '项目', description: '部署', argumentHint: '[环境]' })
    expect(byName['fix:issue']).toMatchObject({ source: '项目', argumentHint: '<编号>' })
    expect(byName['grill']?.source).toBe('项目')
    expect(byName['review']?.source).toBe('用户')
    expect(byName['twg']?.source).toBe('用户')
    expect(byName['sp:brainstorm']).toMatchObject({ source: 'sp' })
    expect(byName['sp:hello']?.description).toBe('打招呼')
    // 未启用 / 被 Flagship 禁用的插件不出现
    expect(Object.keys(byName).filter((n) => n.startsWith('off:') || n.startsWith('dis:'))).toEqual([])
  })

  it('同名优先级：项目 > 用户；同级 .claude > .agents', async () => {
    await put(join(repo, '.claude/skills/a/SKILL.md'), skill('a', '项目 claude'))
    await put(join(repo, '.agents/skills/a/SKILL.md'), skill('a', '项目 agents'))
    await put(join(home, '.claude/skills/a/SKILL.md'), skill('a', '用户'))
    await put(join(home, '.agents/skills/b/SKILL.md'), skill('b', '用户 agents'))
    await put(join(home, '.claude/skills/b/SKILL.md'), skill('b', '用户 claude'))
    const all = await scan()
    expect(all.find((s) => s.name === 'a')).toMatchObject({ source: '项目', description: '项目 claude' })
    expect(all.find((s) => s.name === 'b')).toMatchObject({ source: '用户', description: '用户 claude' })
    expect(all.filter((s) => s.name === 'a' || s.name === 'b')).toHaveLength(2)
  })

  it('frontmatter：缺 name 用目录名，缺 description 取正文首行，user-invocable: false 不列出，坏文件跳过并记日志', async () => {
    await put(join(repo, '.claude/skills/dirname/SKILL.md'), '---\ndescription: 目录名兜底\n---\n')
    await put(join(repo, '.claude/skills/nodesc/SKILL.md'), '---\nname: nodesc\n---\n# 标题\n第一行说明\n')
    await put(join(repo, '.claude/skills/hidden/SKILL.md'), skill('hidden', '隐藏', 'user-invocable: false\n'))
    await put(join(repo, '.claude/skills/model-only/SKILL.md'), skill('model-only', '仅模型', 'disable-model-invocation: true\n'))
    await put(join(repo, '.claude/skills/bad/SKILL.md'), '---\nname: [unclosed\n---\n')
    await mkdir(join(repo, '.claude/skills/empty'), { recursive: true })
    const logs: string[] = []
    const all = await scanSkills({ repoPath: repo, home, disabledPlugins: [], log: (m) => logs.push(m) })
    const names = all.map((s) => s.name)
    expect(names).toContain('dirname')
    expect(all.find((s) => s.name === 'nodesc')?.description).toBe('第一行说明')
    expect(names).not.toContain('hidden')
    expect(names).toContain('model-only')
    expect(names).not.toContain('bad')
    expect(logs.some((l) => l.includes('bad'))).toBe(true)
  })

  it('目录不存在时返回空列表', async () => {
    expect(await scan()).toEqual([])
  })
})

describe('SkillCache', () => {
  it('30 秒内复用扫描结果，过期后重新扫描', async () => {
    const clock = manualClock(0)
    let n = 0
    const cache = new SkillCache(async () => [{ name: `s${++n}`, description: '', source: '项目' }], () => clock.now())
    expect((await cache.list('/r'))[0]?.name).toBe('s1')
    clock.advance(29_000)
    expect((await cache.list('/r'))[0]?.name).toBe('s1')
    clock.advance(2_000)
    expect((await cache.list('/r'))[0]?.name).toBe('s2')
    expect((await cache.list('/other'))[0]?.name).toBe('s3')
  })
})
