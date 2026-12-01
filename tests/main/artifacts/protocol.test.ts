import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { artifactUrl, encodeDocId, resolveArtifactUrl, serveArtifact } from '../../../src/main/artifacts/protocol'

let root: string
let base: string
const lookup = async (slug: string, docId: string): Promise<string | undefined> => (slug === 'demo' && docId === 'report' ? base : undefined)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'artifact-proto-'))
  base = join(root, 'artifacts', 'report')
  await mkdir(join(base, 'img'), { recursive: true })
  await writeFile(join(base, 'index.html'), '<title>x</title>')
  await writeFile(join(base, 'img', 'a.png'), 'png')
  await writeFile(join(root, 'secret.txt'), 'secret')
  await symlink(join(root, 'secret.txt'), join(base, 'link.txt'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('预览协议（TK-339）', () => {
  it('读取文档目录内的文件', async () => {
    const r = await resolveArtifactUrl(artifactUrl('demo', 'report', 'img/a.png'), lookup)
    expect(r).toEqual({ path: expect.stringMatching(/report\/img\/a\.png$/) })
    const res = await serveArtifact(artifactUrl('demo', 'report', 'index.html'), lookup)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
  })

  it('拒绝目录外的文件：..、编码的 ..、符号链接、未知文档', async () => {
    const enc = encodeDocId('report')
    // URL 解析会先折叠 %2e%2e 段：落到文档目录之外的地址同样被拒绝（不返回文件）
    expect(await resolveArtifactUrl(`flagship-artifact://demo/${enc}/%2e%2e/%2e%2e/secret.txt`, lookup)).toHaveProperty('error')
    expect(await resolveArtifactUrl(`flagship-artifact://demo/${enc}/..%2F..%2Fsecret.txt`, lookup)).toMatchObject({ status: 403 })
    expect(await resolveArtifactUrl(artifactUrl('demo', 'report', 'link.txt'), lookup)).toMatchObject({ status: 403 })
    expect(await resolveArtifactUrl(artifactUrl('demo', 'other', 'index.html'), lookup)).toMatchObject({ status: 404 })
    expect((await serveArtifact(artifactUrl('demo', 'report', 'link.txt'), lookup)).status).toBe(403)
  })
})
