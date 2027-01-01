import { PARENT_STEP_LABEL, parentStepOf, subtaskProgress, subtasksOf } from '@flagship/board-core'
import type { ProjectConfig, Task } from '../../shared/types'

/** 父任务与子任务在任务工具里的文字（docs/requirements/subtasks.md）。 */

const kindOf = (t: Task): string => `${t.main?.tentative ? '尝试性' : ''}父任务`

const progressOf = (t: Task, all: readonly Task[]): string => {
  const { finished, total } = subtaskProgress(t.id, all)
  return `子任务 ${finished}/${total}`
}

/** task_list 一行里的层级标记。 */
export function parentTag(t: Task, all: readonly Task[]): string {
  const step = parentStepOf(t, all)
  if (step) return `（${kindOf(t)}，${progressOf(t, all)}，${PARENT_STEP_LABEL[step]}）`
  return t.parentId ? `（${t.parentId} 的子任务${t.syncFix ? '，先解决主工作分支冲突' : ''}）` : ''
}

/** task_get 里的层级说明。 */
export function parentTaskLines(t: Task, all: readonly Task[]): string[] {
  const step = parentStepOf(t, all)
  if (step) {
    const out = [`类型：${kindOf(t)}（${PARENT_STEP_LABEL[step]}，${progressOf(t, all)}）`]
    for (const x of subtasksOf(t.id, all)) out.push(`- 子任务 ${x.id} [${x.status}] ${x.title}`)
    if (t.main?.confirm) out.push(`确认话题：${t.main.confirm}（等用户选择合回 / 还要改 / 放弃）`)
    if (t.main?.sync) out.push(`主工作分支没能自动同步：${problemText(t.main.sync)}`)
    return out
  }
  const parent = all.find((x) => x.id === t.parentId)
  const out = [`所属父任务：${t.parentId ?? ''}${parent ? ` ${parent.title}（分支 ${parent.branch ?? '还没有建'}）` : ''}；合入父任务的分支，不直接合主工作分支`]
  if (t.syncFix) out.push(`先解决主工作分支的同步问题：${problemText(t.syncFix)}`)
  return out
}

function problemText(p: NonNullable<Task['syncFix']>): string {
  return p.files ? `冲突文件 ${p.files.join('、')}` : `合并没有冲突，但检查没过：\n${p.output ?? ''}`
}

/** 父任务验收步骤。 */
function verifySteps(t: Task, project: Pick<ProjectConfig, 'mainBranch' | 'mergeChecks'>): string {
  const mc = project.mergeChecks
  const verify = mc?.verify?.enabled ? mc.verify : undefined
  const full = (verify?.required ?? mc?.commands ?? []).map((c) => `\`${c}\``).join('、')
  return [
    `这是父任务的验收：子任务都已合入分支 ${t.branch ?? ''}。`,
    `1. git switch ${t.branch ?? ''}（不要新切分支）${t.main?.sync ? `，先 git merge ${project.mainBranch} 解决同步问题（${problemText(t.main.sync)}）并提交` : ''}`,
    '2. 对照父任务的验收条件逐条核对整体效果',
    verify ? `3. 跑必跑命令：${full}，以及和父任务整体改动有关的测试（请求合并后，验证 agent 会按全部改动再选一遍）` : `3. 跑完整检查${full !== '' ? `：${full}` : ''}`,
    '4. 小问题直接在这个分支上改并提交。大问题用 task_update(status="blocked", waitFor={reason:"<问题>"}) 退回，由 Architect 加子任务，完成后重新验收',
    '5. 用 task_update(note=…) 写清验收结果（用户确认时会看到这一条），再 merge_request'
  ].join('\n')
}

/** task_claim 的返回：父任务 = 验收步骤；子任务 = 从父任务的分支切出。 */
export function parentClaimText(t: Task, parent: Task | undefined, project: Pick<ProjectConfig, 'mainBranch' | 'mergeChecks'>, reuse: boolean): string {
  if (!parent) return verifySteps(t, project)
  const base = parent.branch ?? ''
  const out = [
    `这是父任务 ${parent.id}《${parent.title}》的子任务，改动合入它的分支 ${base}，不要直接合主工作分支。`,
    reuse ? `沿用已有分支：git switch ${t.branch ?? ''}，再 git merge ${base}，在已有提交的基础上继续` : `从父任务分支切出：git switch -c ${t.branch ?? ''} ${base}`
  ]
  if (t.syncFix) out.push(`开工前先解决主工作分支的同步问题（${problemText(t.syncFix)}）：在任务分支上 git merge ${project.mainBranch}，解决并提交后先 merge_request 一次；合入后任务回到执行中，再做本任务的内容`)
  return out.join('\n')
}
