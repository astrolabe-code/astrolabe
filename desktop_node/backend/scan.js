const fs = require('node:fs')
const path = require('node:path')
const { LANGS, iterFiles } = require('./parse/files')

/** 选目录后「看一眼能读多少」：口径与解析器完全一致，不报假数字 */
function scanDir(root) {
  const t0 = Date.now()
  const abs = path.resolve(root)
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error('目录不存在或不可读')
  }
  const all = iterFiles(abs, { all: true, maxFiles: 200000 })
  const counts = new Map()
  const other = new Map()
  let files = 0
  let otherFiles = 0
  for (const rel of all) {
    const ext = path.extname(rel).toLowerCase()
    if (LANGS[ext]) {
      counts.set(ext, (counts.get(ext) || 0) + 1)
      files += 1
    } else {
      other.set(ext, (other.get(ext) || 0) + 1)
      otherFiles += 1
    }
  }
  const toList = (m) => [...m].sort((a, b) => b[1] - a[1]).map(([ext, n]) => ({ ext, n }))
  return {
    root: abs,
    files,
    byExt: toList(counts),
    otherFiles,
    otherByExt: toList(other).slice(0, 6),
    elapsedMs: Date.now() - t0,
  }
}

module.exports = { scanDir }
