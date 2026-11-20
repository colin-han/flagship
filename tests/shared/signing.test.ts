import { describe, expect, it } from 'vitest'
import { parseCodesignOutput, shouldWarnSigning, signingLabel } from '../../src/shared/signing'
import { inspectSigning } from '../../src/main/update/signing'

const ADHOC = `Executable=/Users/x/Applications/Flagship.app/Contents/MacOS/Flagship
Identifier=com.flagship.app
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=1 flags=0x2(adhoc) hashes=1 location=embedded
Signature=adhoc
TeamIdentifier=not set
`
const CERT = `Identifier=com.flagship.app
Authority=Flagship Local Signing
TeamIdentifier=not set
`

describe('parseCodesignOutput（TK-220）', () => {
  it('ad-hoc / 证书 / 未签名 / 无法识别', () => {
    expect(parseCodesignOutput(ADHOC)).toEqual({ kind: 'adhoc' })
    expect(parseCodesignOutput(CERT)).toEqual({ kind: 'identity', authority: 'Flagship Local Signing' })
    expect(parseCodesignOutput('/x/Flagship.app: code object is not signed at all')).toEqual({ kind: 'unsigned' })
    expect(parseCodesignOutput('')).toEqual({ kind: 'unknown' })
  })
})

describe('shouldWarnSigning / signingLabel', () => {
  it('只在 ad-hoc / 未签名且没选“不再提醒”时提醒', () => {
    expect(shouldWarnSigning({ kind: 'adhoc', dismissed: false })).toBe(true)
    expect(shouldWarnSigning({ kind: 'unsigned', dismissed: false })).toBe(true)
    expect(shouldWarnSigning({ kind: 'adhoc', dismissed: true })).toBe(false)
    expect(shouldWarnSigning({ kind: 'identity', authority: 'a', dismissed: false })).toBe(false)
    expect(shouldWarnSigning({ kind: 'dev', dismissed: false })).toBe(false)
    expect(shouldWarnSigning({ kind: 'unknown', dismissed: false })).toBe(false)
  })
  it('文案带证书名 / ad-hoc', () => {
    expect(signingLabel({ kind: 'identity', authority: 'Flagship Local Signing', dismissed: false })).toContain('Flagship Local Signing')
    expect(signingLabel({ kind: 'adhoc', dismissed: false })).toContain('ad-hoc')
  })
})

describe('inspectSigning', () => {
  it('未打包为 dev；按 codesign 输出判定；执行失败为 unknown', async () => {
    expect(await inspectSigning(undefined, false)).toEqual({ kind: 'dev', dismissed: false })
    expect(await inspectSigning('/a.app', true, async () => ADHOC)).toEqual({ kind: 'adhoc', dismissed: true })
    expect(await inspectSigning('/a.app', false, async () => CERT)).toEqual({ kind: 'identity', authority: 'Flagship Local Signing', dismissed: false })
    expect(await inspectSigning('/a.app', false, async () => { throw new Error('x') })).toEqual({ kind: 'unknown', dismissed: false })
  })
})
