import type { ChatProcess } from '../../src/main/project/setupAssistant'

/** 假的 claude 进程（stream-json）：记录投来的消息，由用例决定怎么答 */
interface Line {
  uuid: string
  message: { content: string }
}

export class FakeProc implements ChatProcess {
  lines: Line[] = []
  kills: string[] = []
  private out: ((c: string) => void)[] = []
  private err: ((c: string) => void)[] = []
  private exits: ((code: number | null) => void)[] = []
  private done: { code: number | null } | undefined
  constructor(
    readonly args: string[],
    private readonly transcript: (row: unknown) => void
  ) {}
  write(d: string): void {
    const l = JSON.parse(d) as Line
    this.lines.push(l)
    this.transcript({ type: 'user', uuid: l.uuid, message: { role: 'user', content: l.message.content } })
  }
  onStdout(cb: (c: string) => void): void {
    this.out.push(cb)
  }
  onStderr(cb: (c: string) => void): void {
    this.err.push(cb)
  }
  onExit(cb: (code: number | null) => void): void {
    if (this.done) cb(this.done.code)
    else this.exits.push(cb)
  }
  kill(s: 'SIGTERM' | 'SIGKILL'): void {
    this.kills.push(s)
    this.exit(null)
  }
  emit(...rows: unknown[]): void {
    for (const cb of this.out) cb(rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  }
  fail(text: string, code: number): void {
    for (const cb of this.err) cb(text)
    this.exit(code)
  }
  exit(code: number | null): void {
    if (this.done) return
    this.done = { code }
    for (const cb of this.exits.splice(0)) cb(code)
  }
  /** 写会话记录：答完一轮 */
  record(text: string): void {
    this.transcript({ type: 'assistant', message: { id: `m-${text}`, content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
  }
  answer(text: string): void {
    this.record(text)
    this.emit(
      { type: 'stream_event', event: { type: 'message_start', message: { id: `m-${text}` } } },
      { type: 'assistant', message: { id: `m-${text}`, content: [{ type: 'text', text }] } },
      { type: 'result', subtype: 'success', is_error: false, result: text }
    )
  }
  arg(name: string): string | undefined {
    const i = this.args.indexOf(name)
    return i < 0 ? undefined : this.args[i + 1]
  }
}
