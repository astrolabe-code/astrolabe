const fs = require('node:fs')
const path = require('node:path')

/** 解析器真正支持的扩展名 → WASM 语法包（扫描页报的「可读」必须与这里一致）
 *  ⚠ 没有单独的 C 语法包：C++ 是 C 的超集，.c/.h 用 cpp 解析即可 */
const LANGS = {
  '.c': 'tree-sitter-cpp.wasm',
  '.h': 'tree-sitter-cpp.wasm',
  '.cc': 'tree-sitter-cpp.wasm',
  '.cpp': 'tree-sitter-cpp.wasm',
  '.cxx': 'tree-sitter-cpp.wasm',
  '.hpp': 'tree-sitter-cpp.wasm',
  '.hh': 'tree-sitter-cpp.wasm',
  '.hxx': 'tree-sitter-cpp.wasm',
  '.java': 'tree-sitter-java.wasm',
  '.py': 'tree-sitter-python.wasm',
  '.pyi': 'tree-sitter-python.wasm',
}

/** 是代码文件、但这一版解析器还不支持的，单独报，不混进「可读」 */
const CODE_EXTS = new Set([
  '.py', '.pyi', '.pyw', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.java', '.go', '.rs', '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h++',
  '.cs', '.csx', '.php', '.phtml', '.rb', '.rake', '.swift', '.kt', '.kts', '.scala',
  '.clj', '.cljs', '.ex', '.exs', '.erl', '.hrl', '.hs', '.lhs', '.ml', '.mli',
  '.fs', '.fsi', '.fsx', '.lua', '.pl', '.pm', '.r', '.jl', '.dart', '.m', '.mm',
  '.groovy', '.vb', '.s', '.asm',
])

const SKIP = new Set([
  '.git', 'node_modules', '.astrolabe', 'dist', '__pycache__',
  '.venv', 'venv', 'build', 'target', 'vendor',
])

const MAX_BYTES = 300 * 1024

/** 递归列文件；all=false 只列可解析的，all=true 列所有代码文件 */
function iterFiles(root, { all = false, maxDepth = 8, maxFiles = 3000 } = {}) {
  const out = []
  const walk = (rel, depth) => {
    if (depth > maxDepth || out.length >= maxFiles) return
    let entries
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP.has(e.name) || e.name.startsWith('.') || e.isSymbolicLink()) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        walk(r, depth + 1)
        continue
      }
      const ext = path.extname(e.name).toLowerCase()
      if (all ? !CODE_EXTS.has(ext) : !LANGS[ext]) continue
      try {
        const st = fs.statSync(path.join(root, r))
        if (!st.isFile() || st.size > MAX_BYTES) continue
      } catch {
        continue
      }
      out.push(r)
      if (out.length >= maxFiles) return
    }
  }
  walk('', 0)
  return out
}

module.exports = { LANGS, CODE_EXTS, SKIP, iterFiles }
