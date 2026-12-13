const store = require('./store')

/** 跨项目搜笔记（标题 + 正文）与节点（名字 / 限定名） */
function search(q, projectRef) {
  const term = String(q || '').trim()
  if (!term) return { notes: [], nodes: [] }

  const projects = projectRef
    ? store.readProjects().filter((p) => p.ref === projectRef)
    : store.readProjects()

  const notes = []
  const nodes = []
  const like = `%${term}%`

  for (const p of projects) {
    let conn
    try {
      conn = store.db(p.ref)
    } catch {
      continue
    }

    let rows = []
    try {
      rows = conn
        .prepare(
          `SELECT ref, title, kind, node_vid AS nodeVid FROM note
           WHERE title LIKE ? ORDER BY mtime DESC LIMIT 10`,
        )
        .all(like)
    } catch {
      rows = []
    }

    // 正文命中：trigram 索引要求 ≥3 字；没有 FTS5 就静默跳过
    if (term.length >= 3) {
      try {
        const hits = conn
          .prepare('SELECT ref FROM note_fts WHERE note_fts MATCH ? LIMIT 10')
          .all(`"${term.replace(/"/g, '""')}"`)
        const have = new Set(rows.map((r) => r.ref))
        const ids = hits.map((h) => h.ref).filter((r) => !have.has(r))
        if (ids.length) {
          const ph = ids.map(() => '?').join(',')
          const more = conn
            .prepare(`SELECT ref, title, kind, node_vid AS nodeVid FROM note WHERE ref IN (${ph})`)
            .all(...ids)
          rows = rows.concat(more)
        }
      } catch {
        /* 没有 FTS5 时只按标题搜 */
      }
    }
    for (const r of rows.slice(0, 10)) {
      notes.push({ ...r, projectRef: p.ref, projectName: p.name })
    }

    try {
      const nrows = conn
        .prepare(
          `SELECT vid, kind, name, qname, file, line FROM node
           WHERE name LIKE ? OR qname LIKE ? ORDER BY kind, qname LIMIT 8`,
        )
        .all(like, like)
      for (const r of nrows) nodes.push({ ...r, projectRef: p.ref, projectName: p.name })
    } catch {
      /* 项目还没解析过就没有 node 表数据 */
    }
  }

  return { notes: notes.slice(0, 20), nodes: nodes.slice(0, 15) }
}

module.exports = { search }
