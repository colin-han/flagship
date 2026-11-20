/** app 代码签名状态（TK-220）：判定纯逻辑，不含执行 codesign 的部分（见 main/update/signing.ts）。 */

export type SigningKind = 'identity' | 'adhoc' | 'unsigned' | 'dev' | 'unknown'

export interface SigningInfo {
  kind: SigningKind
  /** 证书名（kind 为 identity 时） */
  authority?: string
  /** 用户已选择不再提醒 */
  dismissed: boolean
}

/** 本机签名证书的默认名（scripts/setup-signing.sh / sign-mac.sh 一致） */
export const SIGNING_IDENTITY_NAME = 'Flagship Local Signing'
export const SETUP_SIGNING_COMMAND = 'bash scripts/setup-signing.sh'

/**
 * 解析 `codesign -dv --verbose=2 <app>` 的输出（写在 stderr）：
 * `Signature=adhoc` → adhoc；有 `Authority=` 行 → identity（取第一行，即叶子证书名）；`not signed at all` → unsigned；其余 unknown。
 */
export function parseCodesignOutput(text: string): { kind: Exclude<SigningKind, 'dev'>; authority?: string } {
  if (/code object is not signed at all/i.test(text)) return { kind: 'unsigned' }
  if (/^Signature=adhoc\s*$/m.test(text)) return { kind: 'adhoc' }
  const authority = /^Authority=(.+)$/m.exec(text)?.[1]?.trim()
  if (authority) return { kind: 'identity', authority }
  return { kind: 'unknown' }
}

/** 是否需要在界面提醒：ad-hoc（或未签名）且用户没选择不再提醒。dev / unknown 不提醒。 */
export function shouldWarnSigning(info: SigningInfo): boolean {
  return (info.kind === 'adhoc' || info.kind === 'unsigned') && !info.dismissed
}

/** 设置页显示的签名状态文案。 */
export function signingLabel(info: SigningInfo): string {
  switch (info.kind) {
    case 'identity':
      return `证书签名：${info.authority ?? SIGNING_IDENTITY_NAME}`
    case 'adhoc':
      return 'ad-hoc 签名（无稳定证书）'
    case 'unsigned':
      return '未签名'
    case 'dev':
      return '开发模式（未打包，无签名）'
    default:
      return '未知'
  }
}
