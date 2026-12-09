/** 根据项目清单准备浏览器使用的 PaddleOCR 模型，支持在线下载和本地归档。 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { x as extract } from 'tar'

/** 检查指定文件的 SHA-256，缺失的文件视为缓存未命中。
 * @param {string} path 待检查文件。
 * @param {string} digest 清单中的 SHA-256。
 * @returns {Promise<boolean>} 是否存在且内容完整。
 */
async function matchesDigest(path, digest) {
  try {
    return (
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex') === digest
    )
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/** 校验归档与全部目标文件，再把已验证的文件发布到模型目录。
 * @param {{version: string, source: string, models: Record<string, {archive: string, sha256: string, files: Record<string, string>}>}} manifest 固定版本的模型清单。
 * @param {string} modelsDir 站点模型根目录。
 * @param {string} [archiveDir] 离线归档目录，省略时使用清单中的下载地址。
 * @returns {Promise<void>} 所有模型均已就绪。
 */
export async function prepareModels(manifest, modelsDir, archiveDir) {
  for (const [kind, model] of Object.entries(manifest.models)) {
    const destination = join(modelsDir, manifest.version, kind)
    const files = Object.entries(model.files)
    const cached = await Promise.all(
      files.map(([name, digest]) => matchesDigest(join(destination, name), digest)),
    )
    if (cached.every(Boolean)) continue

    // 在目标文件系统上暂存，全部通过校验后才替换旧文件。
    await mkdir(destination, { recursive: true })
    const staging = await mkdtemp(join(destination, '.prepare-'))
    try {
      let archive
      if (archiveDir) {
        archive = await readFile(join(archiveDir, model.archive))
      } else {
        const response = await fetch(manifest.source + '/' + model.archive, {
          signal: AbortSignal.timeout(120_000),
        })
        if (!response.ok) throw new Error(`下载 ${model.archive} 失败 (HTTP ${response.status})`)
        archive = Buffer.from(await response.arrayBuffer())
      }
      if (createHash('sha256').update(archive).digest('hex') !== model.sha256) {
        throw new Error(`${kind} 发布包校验失败`)
      }

      const archivePath = join(staging, model.archive)
      await writeFile(archivePath, archive)
      const members = new Set(files.map(([name]) => basename(model.archive, '.tar') + '/' + name))
      await extract({
        file: archivePath,
        cwd: staging,
        strip: 1,
        strict: true,
        filter: (path, entry) => 'type' in entry && entry.type === 'File' && members.has(path),
      })
      for (const [name, digest] of files) {
        if (!(await matchesDigest(join(staging, name), digest))) throw new Error(`${kind}/${name} 校验失败`)
      }
      for (const [name] of files) await rename(join(staging, name), join(destination, name))
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { 'archive-dir': { type: 'string' } } })
  const manifest = JSON.parse(await readFile(new URL('../src/model-assets.json', import.meta.url), 'utf8'))
  await prepareModels(
    manifest,
    fileURLToPath(new URL('../public/models/', import.meta.url)),
    values['archive-dir'],
  )
}
