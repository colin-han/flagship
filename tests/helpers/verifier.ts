import { Verifier, type VerifierDeps } from '../../src/main/verify/verifier'

/** 合并前验证；默认关闭，用到的测试自己传设置、目录和选测试的结果。 */
export function makeVerifier(d: Pick<VerifierDeps, 'dir' | 'board' | 'events' | 'git' | 'repo' | 'exec'> & Partial<VerifierDeps>): Verifier {
  return new Verifier({
    checks: () => undefined,
    workdir: { locate: async () => undefined, prepare: async () => { throw new Error('没有准备目录') }, clean: async () => undefined },
    select: async () => { throw new Error('没有准备选测试的结果') },
    memory: async () => ({ content: '', version: 'v0' }),
    blocked: () => undefined,
    notifyUser: async () => undefined,
    onChange: () => undefined,
    appActor: 'flagship',
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    log: () => undefined,
    ...d
  })
}
