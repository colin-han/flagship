// electron-builder afterPack 钩子：打 dmg 之前用稳定证书签名（见 scripts/sign-mac.sh）。
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const script = join(dirname(fileURLToPath(import.meta.url)), 'sign-mac.sh')
  execFileSync('bash', [script, app, context.packager.appInfo.id], { stdio: 'inherit' })
}
