import type { Reporter } from 'vitest/node'
import type { gitInfo, writeRecord } from './test-timings-lib.mjs'
export default function timingsReporter(deps?: { argv?: readonly string[]; env?: Record<string, string | undefined>; write?: typeof writeRecord; info?: typeof gitInfo }): Reporter
