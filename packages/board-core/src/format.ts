// 记录条目的时间格式（D-108 M0）：讨论记录、进展记录的条目标题都用本地时间到分钟。

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 本地时间 `YYYY-MM-DD HH:mm`。 */
export function formatMinute(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

