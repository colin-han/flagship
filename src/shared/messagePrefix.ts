/** 写给会话的消息前缀（TK-729）：只在这里写一份。 */
export const FLAGSHIP_EVENT = '[flagship-event]'
/** 用户消息的首行标记 */
export const inputPrefix = (seq: number | string): string => `[input #${seq}]`
