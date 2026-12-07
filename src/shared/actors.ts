/**
 * app 自身的身份（看板上的发言人 / 订阅者 / 事件 actor），不是可 SendMessage 的会话。
 * - `flagship-app`：看板与需求讨论里 app 的标准名；
 * - `flagship`：历史上 app 事件的 actor（APP_EVENT_ACTOR），已有数据里仍会出现，保留识别以兼容。
 * 注意：它不是项目名，也不是任何会话名；收件人过滤、界面显示都以本集合为准。
 */
export const APP_ACTOR = 'flagship-app'
export const APP_ACTORS: ReadonlySet<string> = new Set([APP_ACTOR, 'flagship'])

export const isAppActor = (name: string): boolean => APP_ACTORS.has(name)
