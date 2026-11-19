export const APP_NAME = 'Flagship'

/** electron-vite 构建时注入：`git rev-parse HEAD` 与 package.json 的 version；开发 / 测试环境没有注入。 */
declare const __BUILD_COMMIT__: string | undefined
declare const __APP_VERSION__: string | undefined
export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'unknown'
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev'

/** renderer 是否从热更新 overlay 加载（页面路径在 renderer-overlay/ 下；TK-181）。 */
export function isHotRenderer(pathname: string): boolean {
  return pathname.includes('/renderer-overlay/')
}

/** 界面显示用的版本串，如 `v0.1.0 · 82af9ab`；开发环境没有注入时为 `dev`。 */
export function versionLabel(version: string = APP_VERSION, commit: string = BUILD_COMMIT, hot = false): string {
  const v = version === 'dev' || version === 'unknown' ? version : `v${version}`
  const label = commit === 'unknown' ? v : `${v} · ${commit.slice(0, 7)}`
  return hot ? `${label} · 热更新` : label
}
