import fs from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { runGit } from './commands'

/**
 * 普通测试里代替 bash、tar、du 的最小实现（TK-576）：只认用例里出现的几种简单写法，其余一律抛错。
 * 要验证 shell 本身（转义、进程组、超时结束）的用例放在耗时测试里，不要往这里加语法。
 */
export interface ShellRun {
  code: number
  out: string
}

/** 切成词：处理引号，不支持变量展开 */
function words(text: string): string[] {
  const out: string[] = []
  const re = /\s*((?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+)/gy
  let end = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    end = re.lastIndex
    out.push((m[1] as string).replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|\$(\$|\?|\w+)/g, (_, a?: string, b?: string, c?: string, v?: string) => {
      if (v !== undefined) return unsupported(text)
      if (b !== undefined) return b.includes('$') || b.includes('`') ? unsupported(text) : b.replace(/\\(["\\$`])/g, '$1')
      return a ?? c ?? ''
    }))
  }
  if (text.slice(end).trim() !== '') return unsupported(text)
  return out
}
const unsupported = (text: string): never => {
  throw new Error(`测试用的简易 shell 不支持：${text}。改用注入的假实现，或把用例放进耗时测试组`)
}
/** 按 `;`、`&&`、换行切开，引号里的不算 */
function statements(script: string): { op: string; text: string }[] {
  const out: { op: string; text: string }[] = []
  let op = ';'
  let cur = ''
  for (const m of script.matchAll(/'[^']*'|"(?:\\.|[^"\\])*"|&&|\|\||[;\n]|[^;&|\n'"]+|./gs)) {
    if (m[0] === ';' || m[0] === '\n' || m[0] === '&&' || m[0] === '||') {
      out.push({ op, text: cur })
      op = m[0]
      cur = ''
    } else cur += m[0]
  }
  out.push({ op, text: cur })
  return out.map((s) => ({ op: s.op, text: s.text.trim() })).filter((s) => s.text !== '')
}

export async function runShell(script: string, cwd: string, stopped: () => boolean, env?: NodeJS.ProcessEnv): Promise<ShellRun> {
  // 等某个文件出现的循环
  const loop = /while \[ ! -f "([^"]+)" \]; do sleep [\d.]+; done/
  const wait = loop.exec(script)
  if (wait) {
    const first = await runShell(script.slice(0, wait.index), cwd, stopped, env)
    while (!stopped() && !fs.existsSync(wait[1] as string)) await new Promise((r) => setTimeout(r, 5))
    return first
  }
  const cond = /^if \[ ! -f "([^"]+)" \]; then (.*); fi$/s.exec(script)
  if (cond) return fs.existsSync(resolve(cwd, cond[1] as string)) ? { code: 0, out: '' } : runShell(cond[2] as string, cwd, stopped, env)
  let code = 0
  let out = ''
  for (const s of statements(script)) {
    if ((s.op === '&&' && code !== 0) || (s.op === '||' && code === 0)) continue
    const redirect = /^(.*?)\s*(>>?)\s*("[^"]+"|'[^']+'|[^\s&<>"']+)$/s.exec(s.text)
    const [cmd, ...args] = words(redirect ? (redirect[1] as string) : s.text)
    let text = ''
    code = 0
    if (cmd === 'echo') text = `${args.join(' ')}\n`
    else if (cmd === 'printf' && args.length === 1) text = (args[0] as string).replace(/\\n/g, '\n').replace(/%%/g, '%')
    else if (cmd === 'touch') for (const a of args) fs.appendFileSync(resolve(cwd, a), '')
    else if (cmd === 'true') code = 0
    else if (cmd === 'false') code = 1
    else if (cmd === 'git') {
      const r = runGit(args, { cwd, ...(env ? { env } : {}) })
      ;[code, text] = [r.code, r.stdout.toString() + r.stderr]
    } else if (cmd === 'exit') return { code: Number(args[0] ?? 0), out }
    else if (cmd === 'test' && args[0] === '-f' && args.length === 2) code = fs.existsSync(resolve(cwd, args[1] as string)) ? 0 : 1
    else if (/^[\w.-]+$/.test(cmd ?? '') && !/^(for|while|if|case|sleep|wait|cd|cat|kill|exec|set|export)$/.test(cmd as string)) [code, text] = [127, `bash: ${cmd}: command not found\n`]
    else return unsupported(script)
    if (redirect) fs[redirect[2] === '>>' ? 'appendFileSync' : 'writeFileSync'](resolve(cwd, words(redirect[3] as string)[0] as string), text)
    else out += text
  }
  return { code, out }
}

/** `tar -czf / -tzf / -xzf`：包里是 JSON，条目名与 tar 一致 */
export function runTar(args: readonly string[]): string {
  const file = args[1] as string
  type Entry = { mode: number; data?: string; link?: string }
  if (args[0] === '-czf') {
    const exclude = args.flatMap((a, i) => (args[i - 1] === '--exclude' ? [new RegExp(`^${a.replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`)] : []))
    const root = args[args.indexOf('-C') + 1] as string
    const out: Record<string, Entry> = {}
    const visit = (rel: string): void => {
      const st = fs.lstatSync(join(root, rel))
      const mode = st.mode & 0o777
      if (st.isDirectory()) {
        out[`${rel}/`] = { mode }
        for (const n of fs.readdirSync(join(root, rel)).sort()) if (!exclude.some((re) => re.test(n))) visit(`${rel}/${n}`)
      } else out[rel] = st.isSymbolicLink() ? { mode, link: fs.readlinkSync(join(root, rel)) } : { mode, data: fs.readFileSync(join(root, rel), 'base64') }
    }
    visit('.')
    fs.writeFileSync(file, JSON.stringify(out))
    return ''
  }
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Entry>
  if (args[0] === '-tzf') return Object.keys(entries).map((e) => `${e}\n`).join('')
  if (args[0] !== '-xzf') throw new Error(`测试用的 tar 不支持：${args.join(' ')}`)
  const dest = args[args.indexOf('-C') + 1] as string
  for (const [rel, e] of Object.entries(entries)) {
    const p = join(dest, rel)
    if (rel.endsWith('/')) fs.mkdirSync(p, { recursive: true })
    else {
      fs.mkdirSync(dirname(p), { recursive: true })
      if (e.link !== undefined) fs.symlinkSync(e.link, p)
      else fs.writeFileSync(p, Buffer.from(e.data ?? '', 'base64'), { mode: e.mode })
    }
  }
  return ''
}

/** `du -sk 目录` */
export function runDu(args: readonly string[]): string {
  const dir = args.at(-1) as string
  const size = (p: string): number => {
    const st = fs.lstatSync(p)
    return st.isDirectory() ? fs.readdirSync(p).reduce((n, e) => n + size(join(p, e)), 0) : Math.ceil(st.size / 4096) * 4
  }
  return `${size(dir)}\t${dir}\n`
}
export const isShell = (file: string): boolean => basename(file) === 'bash' || basename(file) === 'sh'
