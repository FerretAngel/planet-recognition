/** 从指定的 planet_wiki 提交生成六类图鉴、分组计数与可离线展示的原图。 */

import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const remote = 'https://github.com/jesongit/planet_wiki.git'
const destination = fileURLToPath(new URL('../public/catalog/', import.meta.url))
const temporary = mkdtempSync(join(tmpdir(), 'planet-wiki-sync-'))
const checkout = process.env.PLANET_WIKI_CHECKOUT || join(temporary, 'wiki')

/** 读取当前检出版本的 UTF-8 文件。
 * @param {string} path 仓库相对路径。
 * @returns {string} 文件内容。
 */
function read(path) {
  return readFileSync(join(checkout, path), 'utf8')
}

/** 执行检出目录中的 Git 命令。
 * @param {...string} args Git 参数。
 * @returns {string} 命令输出。
 */
function git(...args) {
  return execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/** 读取 Wiki 数据表。
 * @param {string} name 数据表文件名，不含扩展名。
 * @returns {object} 数据表内容。
 */
function data(name) {
  return JSON.parse(read('public/data/' + name + '.json'))
}

/** 校验图片字节与 Git 对象一致。
 * @param {Buffer} bytes 图片内容。
 * @returns {string} Git blob 对象摘要。
 */
function blobHash(bytes) {
  return createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')
}

try {
  if (!process.env.PLANET_WIKI_CHECKOUT) {
    execFileSync('git', ['clone', '--depth=1', '--filter=blob:none', '--sparse', remote, checkout], {
      stdio: 'inherit',
    })
    git('sparse-checkout', 'set', 'public/data', 'src/lib')
  }
  const revision = 3
  const dataVersion = data('meta').dataVersion.id
  const sha = git('rev-parse', 'HEAD').trim()
  const tree = new Map(
    git('ls-tree', '-r', sha)
      .trimEnd()
      .split('\n')
      .map((line) => {
        const [object, path] = line.split('\t')
        return [path, object.split(' ')[2]]
      }),
  )
  const images = JSON.parse(read('src/lib/optimized-assets.json')).images
  const supported = new Set(['plants', 'creatures', 'materials', 'cooking', 'furniture', 'appearance'])
  const definitions = read('src/lib/codex.ts')
    .split('export const codexCategories = [')[1]
    .split('] as const')[0]
  const categories = Array.from(definitions.matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g), ([, key, name]) => ({
    key,
    name,
  })).filter((row) => supported.has(row.key))
  if (categories.length !== supported.size) throw new Error('Wiki 分类定义缺失')
  const labels = new Map(categories.map((row) => [row.key, row.name]))
  const rows = data('codex').filter((row) => supported.has(row.category))
  const gathering = data('gardening')
  const detail = new Map()
  const journalKeys = new Map()
  for (const row of gathering.gathering) detail.set(row.id, { ...row, subcategory: row.category })
  for (const row of gathering.flowers) {
    detail.set(row.materialId, { ...row, subcategory: '花卉' })
    journalKeys.set(row.materialId, ['flowers', String(row.plantId)])
  }
  for (const crop of gathering.crops) {
    for (const row of crop.variants) {
      detail.set(row.fruitId, { ...row, subcategory: '作物' })
      journalKeys.set(row.fruitId, ['crop-variants', String(row.plantId)])
    }
  }
  for (const row of data('creatures')) detail.set(row.id, { ...row, subcategory: row.cat })
  for (const row of data('cooking')) {
    detail.set(row.productId, { ...row, subcategory: row.appliance })
    journalKeys.set(row.productId, ['cooking', String(row.id)])
  }
  for (const row of data('furniture').items) detail.set(row.id, { ...row, subcategory: row.group })
  for (const row of data('appearance').items) detail.set(row.id, { ...row, subcategory: row.category })
  const materials = data('materials')
  const groups = new Map()
  const groupTotals = Object.create(null)
  for (const row of rows.filter((row) => row.homepageExclusion === 'package_separate')) {
    const members = new Set((row.configuredMembers || []).map((member) => member.id))
    const name = row.name.normalize('NFKC').replace(/\s/g, '')
    for (const key of new Set([name, name.replaceAll('·', '')])) {
      groupTotals[key] = [...new Set([...(groupTotals[key] || []), members.size])]
    }
    for (const id of members) groups.set(id, row.name)
  }
  // 优先使用图鉴原图；路径不存在时，按相同物品 ID 取专题页面的素材。
  const sources = new Map()
  const items = rows
    .filter((row) => !row.homepageExclusion)
    .map((row) => {
      const topic = detail.get(row.id)
      const icon = [row.icon, topic?.icon, materials[row.id]?.icon, topic?.iconBig]
        .filter(Boolean)
        .map((path) => '/assets/' + path.replace(/^\/?(?:assets\/)?/, ''))
        .map((path) => 'public' + (images[path] || path))
        .find((path) => tree.has(path))
      if (!icon) throw new Error('Wiki 缺少图标：' + row.id + ' ' + row.name)
      const filename = row.id + extname(icon)
      sources.set(filename, icon)
      const subcategory =
        row.category === 'cooking' ? groups.get(row.id) || topic?.subcategory : topic?.subcategory
      const journalKey = journalKeys.get(row.id) ?? [
        row.category === 'plants' || row.category === 'materials' ? 'codex' : row.category,
        String(row.id),
      ]
      return {
        id: row.id,
        name: row.name,
        category: row.category,
        journalKey,
        subcategory: subcategory || labels.get(row.category),
        icon: 'catalog/' + sha + '/icons/' + filename,
      }
    })
  const version = join(destination, sha)
  mkdirSync(join(version, 'icons'), { recursive: true })
  const download = promisify(execFile)
  const queue = [...sources.entries()].values()
  /** 从固定提交读取图片，并验证 Git 对象摘要后写入本地图鉴。
   * @returns {Promise<void>} 此队列中的图片已写入。
   */
  async function copyIcons() {
    for (const [filename, path] of queue) {
      const output = join(version, 'icons', basename(filename))
      const local = join(checkout, path)
      let bytes
      if (existsSync(local)) bytes = readFileSync(local)
      else if (existsSync(output)) bytes = readFileSync(output)
      if (!bytes || blobHash(bytes) !== tree.get(path)) {
        const url = 'https://raw.githubusercontent.com/jesongit/planet_wiki/' + sha + '/' + path
        const result = await download(
          'curl',
          ['-fsSL', '--retry', '5', '--retry-all-errors', '--max-time', '45', url],
          { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
        )
        bytes = result.stdout
      }
      if (blobHash(bytes) !== tree.get(path)) throw new Error('图标与 Wiki 提交不一致：' + path)
      writeFileSync(output, bytes)
    }
  }
  await Promise.all(Array.from({ length: 8 }, copyIcons))
  writeFileSync(
    join(version, 'catalog.json'),
    JSON.stringify({ sha, revision, dataVersion, categories, items, groupTotals }),
  )
  const pointer = join(destination, 'current.json')
  writeFileSync(pointer + '.tmp', JSON.stringify({ sha, revision }) + '\n')
  renameSync(pointer + '.tmp', pointer)
  console.log('图鉴版本 %s，%d 个条目及图标', sha, items.length)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
