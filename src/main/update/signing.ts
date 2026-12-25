import { execBounded, type BoundedExecError } from '../proc/boundedExec'
import { parseCodesignOutput, type SigningInfo } from '../../shared/signing'

export type CodesignRunner = (bundlePath: string) => Promise<string>

/** 运行 `codesign -dv --verbose=2`；信息写在 stderr，对未签名的 app 会以非零退出，两种情况都返回输出文本。 */
export const runCodesign: CodesignRunner = async (bundlePath) => {
  const r = await execBounded('/usr/bin/codesign', ['-dv', '--verbose=2', bundlePath], { timeout: 10_000 }).catch((e: BoundedExecError) => e)
  return `${r.stdout}\n${r.stderr}`
}

/** 检查已打包 app 的签名状态；未打包（bundlePath 为空）为 dev；执行失败为 unknown。 */
export async function inspectSigning(bundlePath: string | undefined, dismissed: boolean, run: CodesignRunner = runCodesign): Promise<SigningInfo> {
  if (!bundlePath) return { kind: 'dev', dismissed }
  try {
    const r = parseCodesignOutput(await run(bundlePath))
    return { kind: r.kind, ...(r.authority ? { authority: r.authority } : {}), dismissed }
  } catch {
    return { kind: 'unknown', dismissed }
  }
}
