const store = require('./store')

/** 写作进度：各类节点总数，以及「写过小结」覆盖了多少 */
function writing(ref) {
  const conn = store.db(ref)

  const byKind = conn
    .prepare(
      `SELECT n.kind AS kind, COUNT(*) AS total,
              COUNT(DISTINCT CASE WHEN s.node_vid IS NULL THEN NULL ELSE n.vid END) AS covered
       FROM node n
       LEFT JOIN (SELECT DISTINCT node_vid FROM note WHERE kind = 'summary' AND node_vid != 0) s
         ON s.node_vid = n.vid
       WHERE n.kind != 'dir'
       GROUP BY n.kind
       ORDER BY total DESC`,
    )
    .all()

  const nodes = byKind.reduce((sum, r) => sum + r.total, 0)
  const summary = conn
    .prepare("SELECT COUNT(DISTINCT node_vid) AS n FROM note WHERE kind = 'summary' AND node_vid != 0")
    .get().n
  const noted = conn
    .prepare('SELECT COUNT(DISTINCT node_vid) AS n FROM note WHERE node_vid != 0')
    .get().n

  return { nodes, noted, summary, byKind }
}

module.exports = { writing }
