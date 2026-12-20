import { quotaBadgeText, QUOTA_KIND_LABEL } from '@shared/quota'
import type { SessionRuntime } from '@shared/types'

/** 左栏会话行的限额徽标（TK-224）：「限额中 · HH:MM 重置」；悬停显示账号（profile）与原始错误文本。没有限额返回 undefined。
 * 徽标可点击（TK-64）：额度提前恢复时可手动解除（菜单里的「额度已恢复，立即解除」）。 */
export function quotaChip(quota: SessionRuntime['quota'], now: number): { text: string; title: string } | undefined {
  if (!quota) return undefined
  const account = quota.profile === 'official' ? '官方 Claude 账号' : `profile ${quota.profile}`
  const kind = QUOTA_KIND_LABEL[quota.kind]
  return { text: quotaBadgeText(quota, now), title: `${account}${kind ? `（${kind}限额）` : ''}：同一账号下的会话共用限额，重置前休眠、不接单、不唤醒，到点自动恢复\n${quota.text}\n额度已提前恢复时可手动解除（点徽标操作）` }
}
