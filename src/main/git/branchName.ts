/**
 * 新任务的分支名（TK-202）：两个项目共用同一仓库时任务编号各自独立，中文标题的 slug 又都是 item，
 * 会撞出同名分支并互相覆盖。基础名已存在就依次换 `<基础名>-<项目 slug>`、`…-2`、`…-3`，绝不复用别人的分支。
 */
export async function freeBranchName(base: string, projectSlug: string, exists?: (branch: string) => Promise<boolean>): Promise<string> {
  if (!exists || !(await exists(base))) return base
  const withProject = `${base}-${projectSlug}`
  if (!(await exists(withProject))) return withProject
  for (let i = 2; i < 100; i++) {
    const c = `${withProject}-${i}`
    if (!(await exists(c))) return c
  }
  throw new Error(`无法为 ${base} 生成不冲突的分支名`)
}
