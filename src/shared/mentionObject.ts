/** 主入口 @ 选中的目标对象（TK-230）：讨论 D-n / 任务 TK-n / 路线图阶段 P-n。 */
export type MentionObjectKind = 'discussion' | 'task' | 'phase'

export interface MentionObject {
  kind: MentionObjectKind
  id: string
  /** 标题快照（标签显示用） */
  title: string
}

export const OBJECT_KIND_LABEL: Record<MentionObjectKind, string> = { discussion: '讨论', task: '任务', phase: '阶段' }

const OBJECT_ID_RE: Record<MentionObjectKind, RegExp> = { discussion: /^D-\d+$/i, task: /^TK-\d+$/i, phase: /^P-\d+$/i }

/** 由编号判断对象类型（不区分大小写）；不是对象编号返回 undefined。 */
export function objectKindOf(ref: string): MentionObjectKind | undefined {
  return (Object.keys(OBJECT_ID_RE) as MentionObjectKind[]).find((k) => OBJECT_ID_RE[k].test(ref))
}

/** 标签 / 角标文案："回复讨论 D-36" / "TK-227 留言" / "关于阶段 P-2"。 */
export function targetLabel(t: Pick<MentionObject, 'kind' | 'id'>): string {
  return t.kind === 'discussion' ? `回复讨论 ${t.id}` : t.kind === 'task' ? `${t.id} 留言` : `关于阶段 ${t.id}`
}

/** 交给 architect 的阶段消息首行。 */
export const phaseMessagePrefix = (id: string): string => `[关于阶段 ${id}]`
