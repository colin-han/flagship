/** 写终端前的检查：用户是不是正在这个会话里打字。对话框检查见 ptyHub 的 isDialogScreen。 */
export interface TypingSources {
  interventions: { isActive(name: string): boolean }
  ptyHub: { lastUserInputAt(name: string): number | undefined }
}

/** 最近一次用户输入的时间；正在介入中算「刚刚」。 */
export const lastTypedAt = (s: TypingSources, name: string): number | undefined => (s.interventions.isActive(name) ? Date.now() : s.ptyHub.lastUserInputAt(name))
