/**
 * 海獭船长形象（D-162，TK-668）：雪碧图 resources/mascot/captain-otter-sprite.png 是 4 列 2 行的 8 个姿势，这里只管「姿势名 → 第几列第几行」。
 * 纯函数、不引用图片，方便单测。
 */
export const MASCOT_POSES = ['idle', 'lookout', 'wave', 'point', 'think', 'celebrate', 'alert', 'sleep'] as const

export type MascotPose = (typeof MASCOT_POSES)[number]

export interface MascotCell {
  /** 第几列，从 0 起 */
  col: number
  /** 第几行，从 0 起 */
  row: number
}

/** 雪碧图的列数与行数；每格是正方形。 */
export const MASCOT_COLS = 4
export const MASCOT_ROWS = 2

const CELLS: Readonly<Record<MascotPose, MascotCell>> = {
  idle: { col: 0, row: 0 },
  lookout: { col: 1, row: 0 },
  wave: { col: 2, row: 0 },
  point: { col: 3, row: 0 },
  think: { col: 0, row: 1 },
  celebrate: { col: 1, row: 1 },
  alert: { col: 2, row: 1 },
  sleep: { col: 3, row: 1 }
}

/** 姿势名对应的格子。 */
export function mascotCell(pose: MascotPose): MascotCell {
  return CELLS[pose]
}
