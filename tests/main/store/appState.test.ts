import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadAppState, parseAppState, serializeAppState } from '../../../src/main/store/appState'

describe('parseAppState', () => {
  it('reads the new format', () => {
    expect(parseAppState({ openProjects: ['a', 'b'], lastProject: 'b' })).toEqual({ openProjects: ['a', 'b'], lastProject: 'b' })
  })

  it('reads the legacy { lastProject } format as a single open project', () => {
    expect(parseAppState({ lastProject: 'old' })).toEqual({ openProjects: ['old'], lastProject: 'old' })
  })

  it('prefers openProjects over lastProject and drops duplicates / non-strings', () => {
    expect(parseAppState({ openProjects: ['a', 'a', 3, '', 'b'], lastProject: 'z' })).toEqual({
      openProjects: ['a', 'b'],
      lastProject: 'z'
    })
  })

  it('keeps lastProject when every window was closed', () => {
    expect(parseAppState({ openProjects: [], lastProject: 'a' })).toEqual({ openProjects: [], lastProject: 'a' })
  })

  it('tolerates junk', () => {
    expect(parseAppState(null)).toEqual({ openProjects: [] })
    expect(parseAppState([1])).toEqual({ openProjects: [] })
    expect(parseAppState({ lastProject: 5 })).toEqual({ openProjects: [], lastProject: undefined })
  })
})

describe('loadAppState', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fs-state-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('returns empty state when the file does not exist', async () => {
    expect(await loadAppState(join(dir, 'state.json'))).toEqual({ openProjects: [] })
  })

  it('round-trips through serializeAppState', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, serializeAppState({ openProjects: ['a'], lastProject: 'a' }))
    expect(await loadAppState(file)).toEqual({ openProjects: ['a'], lastProject: 'a' })
  })

  it('throws on corrupt JSON', async () => {
    const file = join(dir, 'state.json')
    await writeFile(file, '{oops')
    await expect(loadAppState(file)).rejects.toThrow()
  })
})
