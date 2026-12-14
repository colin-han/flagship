import { mkdtemp, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WELCOME_MARKER, markWelcomeSeen, shouldShowWelcome } from '../../src/main/welcome'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'flagship-welcome-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const hasMarker = (): Promise<boolean> => access(join(dir, WELCOME_MARKER)).then(() => true, () => false)

describe('首次启动欢迎页的显示判定（TK-453）', () => {
  it('全新数据目录（没有标记、没有项目）：显示；写标记后不再显示', async () => {
    expect(await shouldShowWelcome(dir, 0)).toBe(true)
    expect(await hasMarker()).toBe(false)
    await markWelcomeSeen(dir)
    expect(await shouldShowWelcome(dir, 0)).toBe(false)
  })

  it('老用户升级（没有标记但已有项目）：不显示，并补写标记', async () => {
    expect(await shouldShowWelcome(dir, 2)).toBe(false)
    expect(await hasMarker()).toBe(true)
    expect(await shouldShowWelcome(dir, 0)).toBe(false)
  })
})
