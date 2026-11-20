import { describe, expect, it } from 'vitest'
import { isEnvName, maskEnvLine, sanitizeEnvNameList, splitEnvAssignment } from '../../src/shared/envNames'

const TOKEN = 'sk-abc123SECRETtoken'

describe('envNames（TK-206）', () => {
  it('合法变量名判定', () => {
    expect(isEnvName('ANTHROPIC_AUTH_TOKEN')).toBe(true)
    expect(isEnvName('_x1')).toBe(true)
    for (const bad of ['', '1A', 'A-B', 'A B', `A=${TOKEN}`, TOKEN]) expect(isEnvName(bad)).toBe(false)
  })

  it('splitEnvAssignment：只认 KEY 合法的 KEY=value', () => {
    expect(splitEnvAssignment(`K=${TOKEN}`)).toEqual({ name: 'K', value: TOKEN })
    expect(splitEnvAssignment('K=')).toEqual({ name: 'K', value: '' })
    expect(splitEnvAssignment(`bad-k=${TOKEN}`)).toBeNull()
    expect(splitEnvAssignment(TOKEN)).toBeNull()
  })

  it('maskEnvLine：从不输出值', () => {
    expect(maskEnvLine('OK')).toBe('OK')
    expect(maskEnvLine(`ANTHROPIC_AUTH_TOKEN=${TOKEN}`)).toBe('ANTHROPIC_AUTH_TOKEN=***')
    for (const l of [TOKEN, `bad-k=${TOKEN}`, `=${TOKEN}`]) expect(maskEnvLine(l)).not.toContain(TOKEN)
  })

  it('sanitizeEnvNameList：保留合法名、拆出值、丢弃其余并去重', () => {
    const r = sanitizeEnvNameList(['A', `B=${TOKEN}`, TOKEN, 'A', 'C=', 'bad-k=x'])
    expect(r.names).toEqual(['A', 'B', 'C'])
    expect(r.moved).toEqual({ B: TOKEN })
    expect(r.dropped).toBe(4)
    expect(JSON.stringify(r.names)).not.toContain(TOKEN)
  })
})
