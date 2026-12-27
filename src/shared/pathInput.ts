/** 路径输入框的解析结果（TK-595） */
export type PathResolution = { ok: true; path: string } | { ok: false; error: string }
