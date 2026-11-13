export const APP_NAME = 'Flagship'

/** electron-vite 构建时注入的 `git rev-parse HEAD`；开发/测试环境没有注入。 */
declare const __BUILD_COMMIT__: string | undefined
export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'unknown'
