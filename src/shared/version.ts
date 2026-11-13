export const APP_NAME = 'Flagship'

/** electron-vite 构建时注入：`git rev-parse HEAD` 与 package.json 的 version；开发 / 测试环境没有注入。 */
declare const __BUILD_COMMIT__: string | undefined
declare const __APP_VERSION__: string | undefined
export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'unknown'
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev'

/** 界面显示用的版本串，如 `v0.1.0 · 82af9ab`；开发环境没有注入时为 `dev`。 */
export function versionLabel(version: string = APP_VERSION, commit: string = BUILD_COMMIT): string {
  const v = version === 'dev' || version === 'unknown' ? version : `v${version}`
  return commit === 'unknown' ? v : `${v} · ${commit.slice(0, 7)}`
}
