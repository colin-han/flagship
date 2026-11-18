/** Flagship 启动的会话里默认禁用的插件（TK-143）：只写进会话的 --settings，不改用户级 ~/.claude/settings.json。 */
export const DEFAULT_DISABLED_SESSION_PLUGINS: readonly string[] = ['cc-plugin-you-should-know@builtin']

/** 插件全名：`name@marketplace`。 */
export const PLUGIN_ID_RE = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/

/** 生效的禁用列表：未配置用默认；显式配置的空数组表示"不禁用任何插件"。 */
export const disabledSessionPlugins = (configured: readonly string[] | undefined): readonly string[] => configured ?? DEFAULT_DISABLED_SESSION_PLUGINS
