/** 用微型归档验证在线准备、离线修复、缓存复用和校验失败后的状态。 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { c as pack } from 'tar'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { prepareModels } from '../../scripts/prepare-models.mjs'

let folder: string, models: string, destination: string
let archive: Buffer<ArrayBufferLike>
let manifest: Parameters<typeof prepareModels>[0]

/** 计算测试清单中的内容摘要。
 * @param {string|Buffer} data 待校验的内容。
 * @returns {string} 十六进制 SHA-256。
 */
function digest(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'model-archive-'))
  models = join(folder, 'public')
  destination = join(models, 'v1', 'det')
  await mkdir(join(folder, 'det'))
  const files = { 'inference.onnx': 'test model', 'inference.yml': 'dictionary' }
  for (const [name, data] of Object.entries({ ...files, 'extra.txt': 'unused' })) {
    await writeFile(join(folder, 'det', name), data)
  }
  await pack({ cwd: folder, file: join(folder, 'det.tar') }, ['det'])
  archive = await readFile(join(folder, 'det.tar'))
  manifest = {
    version: 'v1',
    source: 'https://models.example',
    models: {
      det: {
        archive: 'det.tar',
        sha256: digest(archive),
        files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, digest(data)])),
      },
    },
  }
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(folder, { recursive: true, force: true })
})

test('downloads only on a cache miss and publishes only listed files', async () => {
  const fetchModel = vi.fn().mockResolvedValue(new Response(new Uint8Array(archive)))
  vi.stubGlobal('fetch', fetchModel)
  await prepareModels(manifest, models)
  await prepareModels(manifest, models)
  expect(fetchModel).toHaveBeenCalledExactlyOnceWith('https://models.example/det.tar', {
    signal: expect.any(AbortSignal),
  })
  expect((await readdir(destination)).sort()).toEqual(['inference.onnx', 'inference.yml'])
  expect(await readFile(join(destination, 'inference.onnx'), 'utf8')).toBe('test model')
})

test('repairs corrupt cached files from an offline archive', async () => {
  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, 'inference.onnx'), 'damaged')
  await prepareModels(manifest, models, folder)
  expect(await readFile(join(destination, 'inference.onnx'), 'utf8')).toBe('test model')
})

test.each(['archive', 'member'])(
  'rejects a bad %s digest before replacing any cached file',
  async (failure) => {
    await mkdir(destination, { recursive: true })
    await writeFile(join(destination, 'inference.onnx'), 'previous contents')
    if (failure === 'archive') manifest.models.det.sha256 = digest('bad archive')
    else manifest.models.det.files['inference.yml'] = digest('bad member')
    await expect(prepareModels(manifest, models, folder)).rejects.toThrow('校验失败')
    expect(await readdir(destination)).toEqual(['inference.onnx'])
    expect(await readFile(join(destination, 'inference.onnx'), 'utf8')).toBe('previous contents')
  },
)

test('reports download failures and removes temporary files', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })))
  await expect(prepareModels(manifest, models)).rejects.toThrow('HTTP 503')
  expect(await readdir(destination)).toEqual([])
})
