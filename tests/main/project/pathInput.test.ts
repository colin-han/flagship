import { describe, expect, it } from 'vitest'
import { resolvePathInput } from '../../../src/main/project/pathInput'

const env = { WORK: '/srv/work', NAME: 'demo', EMPTY: '', REL: 'relative/dir', SECRET: 'not-for-output' }
const resolve = (input: string, exists: (p: string) => boolean = () => false): string => {
  const r = resolvePathInput(input, { env, home: '/home/u', exists })
  return r.ok ? r.path : `错误：${r.error}`
}

describe('resolvePathInput', () => {
  it('~ 开头展开为主目录', () => {
    expect(resolve('~')).toBe('/home/u')
    expect(resolve('~/projects/demo')).toBe('/home/u/projects/demo')
    expect(resolve('/a/~/b')).toBe('/a/~/b')
    expect(resolve('~other/x')).toContain('不支持 ~其他用户')
  })

  it('环境变量可出现在任意位置', () => {
    expect(resolve('$WORK/demo')).toBe('/srv/work/demo')
    expect(resolve('${WORK}/a-${NAME}/b')).toBe('/srv/work/a-demo/b')
    expect(resolve('/x/$NAME')).toBe('/x/demo')
    expect(resolve('/x/price$')).toBe('/x/price$')
  })

  it('变量未定义或为空时报出变量名', () => {
    expect(resolve('$NOPE/x')).toBe('错误：环境变量 NOPE 未定义或为空')
    expect(resolve('/x/${EMPTY}')).toBe('错误：环境变量 EMPTY 未定义或为空')
    expect(resolve('/x/$constructor')).toContain('constructor 未定义')
  })

  it('反斜杠转义与整段引号', () => {
    expect(resolve('~/My\\ Repo')).toBe('/home/u/My Repo')
    expect(resolve("'/x/My $NAME'")).toBe('/x/My $NAME')
    expect(resolve('"/x/My $NAME"')).toBe('/x/My demo')
    expect(resolve('"~/My Repo"')).toBe('/home/u/My Repo')
    expect(resolve('/x/\\$NAME')).toBe('/x/$NAME')
    expect(resolve('"/x/a\\ b"')).toBe('/x/a\\ b')
    expect(resolve("'/x")).toContain('引号没有配对')
  })

  it('去掉首尾空格，规范化 / 与 ..', () => {
    expect(resolve('  /a//b/../c/  ')).toBe('/a/c')
    expect(resolve('/')).toBe('/')
  })

  it('不执行命令、不支持默认值写法与通配符', () => {
    expect(resolve('/x/$(whoami)')).toContain('不支持命令替换')
    expect(resolve('/x/`whoami`')).toContain('不支持命令替换')
    expect(resolve('"/x/`id`"')).toContain('不支持命令替换')
    expect(resolve('/x/${NAME:-y}')).toContain('只支持 $NAME 和 ${NAME}')
    expect(resolve('/x/${NAME')).toContain('只支持 $NAME 和 ${NAME}')
    expect(resolve('/x/*')).toContain('不支持通配符')
  })

  it('展开后仍须是绝对路径，报错不带变量的值', () => {
    expect(resolve('relative')).toContain('绝对路径')
    expect(resolve('$REL')).toContain('绝对路径')
    expect(resolve('$SECRET')).not.toContain('not-for-output')
    expect(resolve('   ')).toContain('请填写路径')
  })

  it('磁盘上存在和原文完全相同的绝对路径时按原文用', () => {
    const literal = '/x/$NAME\\dir'
    expect(resolve(literal, (p) => p === literal)).toBe(literal)
    expect(resolve('$WORK', () => true)).toBe('/srv/work')
  })
})
