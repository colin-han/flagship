import { describe, expect, it } from 'vitest'
import { changedChecks, checkLine, commandsLine, toggleCheckSwitch, trialSteps, type CheckConfig } from '../../src/shared/checkSetup'

describe('一句话说明会跑什么', () => {
  it.each([
    [['yarn install --immutable', 'yarn lint', 'yarn typecheck', 'yarn test'], 'lint、类型检查、测试'],
    [['cargo clippy', 'cargo test', 'cargo build'], 'lint、测试、构建'],
    [['npx playwright test'], '端到端测试'],
    [['npm ci'], '安装依赖'],
    [['/opt/e2e/bin/pytest -q'], '测试'],
    [['make check', 'pytest -q'], 'make check、测试'],
    [[], '']
  ])('%j', (commands, line) => expect(commandsLine(commands)).toBe(line))

  it('每晚写明时间，合并前验证写明测试种类', () => {
    const cfg: CheckConfig = { mergeChecks: { commands: ['yarn lint'], full: { commands: [{ run: 'yarn test' }] }, verify: { required: ['yarn lint'], groups: [{ name: '单元测试', files: ['tests/**'], run: 'yarn test {files}' }] } } }
    expect(checkLine(cfg, 'nightly')).toBe('20:00 跑 测试')
    expect(checkLine(cfg, 'verify')).toBe('挑着跑 单元测试；合并时再跑 lint')
    expect(checkLine({}, 'merge')).toBe('')
  })
})

describe('改了哪几项、试跑什么', () => {
  const before: CheckConfig = { mergeChecks: { commands: ['a'], full: { commands: [{ run: 'all' }] } }, subRepos: [{ path: 'x', checks: ['m'] }, { path: 'y' }] }

  it('分档里重复的命令只跑一次；每晚全量测试不试跑', () => {
    const after: CheckConfig = { ...before, mergeChecks: { commands: ['a', 'b'], tiers: [{ name: 'docs', when: ['docs/**'], commands: ['a', 'c'] }], full: { commands: [{ run: 'all2' }] } } }
    expect(changedChecks(before, after)).toEqual(['merge', 'nightly'])
    expect(trialSteps(before, after)).toEqual([{ command: 'a' }, { command: 'b' }, { command: 'c' }])
  })

  it('没变的不跑；子仓库只跑改了的', () => {
    const after: CheckConfig = { ...before, subRepos: [{ path: 'x', checks: ['m'] }, { path: 'y', checks: ['n'] }] }
    expect(changedChecks(before, after)).toEqual(['sub:y'])
    expect(trialSteps(before, after)).toEqual([{ command: 'n', sub: 'y' }])
    expect(changedChecks(before, before)).toEqual([])
  })
})

it('新建项目的开关：打开合并前验证会带上合并检查，关掉合并检查会一起关掉它', () => {
  expect(toggleCheckSwitch([], 'verify', true)).toEqual(['merge', 'verify'])
  expect(toggleCheckSwitch(['merge', 'verify', 'nightly'], 'merge', false)).toEqual(['nightly'])
})
