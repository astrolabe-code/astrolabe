const crypto = require('node:crypto')
const store = require('./store')
const { makeVid } = require('./parse/scan')

const ACTIONS = new Set([
  'add_node',
  'update_node',
  'remove_node',
  'add_edge',
  'update_edge',
  'remove_edge',
])

function requireReason(reason) {
  const r = String(reason || '').trim()
  if (!r) throw new Error('必须填写改图理由')
  return r
}

function logCurate(conn, action, target, reason, detail) {
  if (!ACTIONS.has(action)) throw new Error(`未知改图动作：${action}`)
  conn
    .prepare('INSERT INTO curate_log (action, target, reason, detail, at) VALUES (?, ?, ?, ?, ?)')
    .run(action, String(target ?? ''), reason, detail ? JSON.stringify(detail) : '', new Date().toISOString())
}

function qnameOf(file, name) {
  return file ? `${file}:${name}` : name
}

function addNode(ref, patch, reason) {
  const r = requireReason(reason)
  const name = String(patch?.name || '').trim()
  if (!name) throw new Error('节点名不能为空')
  const kind = String(patch?.kind || 'function').trim() || 'function'
  const file = String(patch?.file || '').trim()
  const line = Math.max(0, Number(patch?.line) || 0)
  const conn = store.db(ref)

  let vid = makeVid(kind, file, name)
  if (conn.prepare('SELECT 1 FROM node WHERE vid = ?').get(vid)) {
    vid = Number(`0x${crypto.randomBytes(6).toString('hex')}`)
  }

  conn.transaction(() => {
    conn
      .prepare(
        'INSERT INTO node (vid, kind, name, qname, file, line, origin) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(vid, kind, name, qnameOf(file, name), file, line, 'manual')
    logCurate(conn, 'add_node', vid, r, { kind, name, file, line })
  })()
  return { vid }
}

function updateNode(ref, vid, patch, reason) {
  const r = requireReason(reason)
  const conn = store.db(ref)
  const old = conn.prepare('SELECT * FROM node WHERE vid = ?').get(Number(vid))
  if (!old) throw new Error('节点不存在')

  const kind = String(patch?.kind ?? old.kind)
  const name = String(patch?.name ?? old.name).trim() || old.name
  const file = String(patch?.file ?? old.file)
  const line = Math.max(0, Number(patch?.line ?? old.line) || 0)
  const newVid = makeVid(kind, file, name)
  if (newVid !== old.vid && conn.prepare('SELECT 1 FROM node WHERE vid = ?').get(newVid)) {
    throw new Error('改完会和已有节点重名，请换个名字')
  }

  conn.transaction(() => {
    conn
      .prepare('UPDATE node SET vid=?, kind=?, name=?, qname=?, file=?, line=?, origin=? WHERE vid=?')
      .run(newVid, kind, name, qnameOf(file, name), file, line, 'manual', old.vid)
    if (newVid !== old.vid) {
      // 笔记 / 白板 / 边 都跟着走，别把挂在上面的内容留在旧身份下
      conn.prepare('UPDATE note SET node_vid = ? WHERE node_vid = ?').run(newVid, old.vid)
      conn.prepare('UPDATE board SET node_vid = ? WHERE node_vid = ?').run(newVid, old.vid)
      conn.prepare('UPDATE edge SET src = ? WHERE src = ?').run(newVid, old.vid)
      conn.prepare('UPDATE edge SET dst = ? WHERE dst = ?').run(newVid, old.vid)
    }
    logCurate(conn, 'update_node', newVid, r, {
      from: old.vid,
      patch: { kind, name, file, line },
    })
  })()
  return { vid: newVid, oldVid: old.vid }
}

function removeNode(ref, vid, reason) {
  const r = requireReason(reason)
  const conn = store.db(ref)
  const old = conn.prepare('SELECT name FROM node WHERE vid = ?').get(Number(vid))
  if (!old) throw new Error('节点不存在')
  let edges = 0
  conn.transaction(() => {
    edges = conn
      .prepare('DELETE FROM edge WHERE src = ? OR dst = ?')
      .run(Number(vid), Number(vid)).changes
    conn.prepare('DELETE FROM node WHERE vid = ?').run(Number(vid))
    logCurate(conn, 'remove_node', vid, r, { name: old.name, edges })
  })()
  return { removed: Number(vid), edges }
}

function addEdge(ref, from, to, type, reason) {
  const r = requireReason(reason)
  const a = Number(from)
  const b = Number(to)
  if (!a || !b) throw new Error('两端都要选节点')
  if (a === b) throw new Error('不能连自己')
  const conn = store.db(ref)
  if (!conn.prepare('SELECT 1 FROM node WHERE vid = ?').get(a)) throw new Error('起点节点不存在')
  if (!conn.prepare('SELECT 1 FROM node WHERE vid = ?').get(b)) throw new Error('终点节点不存在')
  const kind = String(type || 'call').trim() || 'call'
  let id = 0
  conn.transaction(() => {
    id = Number(
      conn
        .prepare('INSERT INTO edge (src, dst, type, origin) VALUES (?, ?, ?, ?)')
        .run(a, b, kind, 'manual').lastInsertRowid,
    )
    logCurate(conn, 'add_edge', id, r, { from: a, to: b, type: kind })
  })()
  return { id }
}

function updateEdge(ref, id, type, reason) {
  const r = requireReason(reason)
  const conn = store.db(ref)
  const old = conn.prepare('SELECT * FROM edge WHERE id = ?').get(Number(id))
  if (!old) throw new Error('这条边不存在')
  const kind = String(type || old.type).trim() || old.type
  conn.transaction(() => {
    conn.prepare('UPDATE edge SET type = ?, origin = ? WHERE id = ?').run(kind, 'manual', old.id)
    logCurate(conn, 'update_edge', old.id, r, { from: old.type, to: kind })
  })()
  return { id: old.id }
}

function removeEdge(ref, id, reason) {
  const r = requireReason(reason)
  const conn = store.db(ref)
  const n = conn.prepare('DELETE FROM edge WHERE id = ?').run(Number(id)).changes
  if (!n) throw new Error('这条边不存在')
  logCurate(conn, 'remove_edge', id, r, {})
  return { removed: Number(id) }
}

function manual(ref) {
  const conn = store.db(ref)
  return {
    nodes: conn.prepare("SELECT vid FROM node WHERE origin = 'manual'").all().map((r) => r.vid),
    edges: conn.prepare("SELECT id FROM edge WHERE origin = 'manual'").all().map((r) => r.id),
    log: conn
      .prepare('SELECT id, action, target, reason, detail, at FROM curate_log ORDER BY id DESC LIMIT 100')
      .all(),
  }
}

/** 单跳出入边（改图面板用） */
function edgesOf(ref, vid) {
  const conn = store.db(ref)
  const out = conn
    .prepare(
      `SELECT e.id, e.src, e.dst, e.type, e.origin, n.name, n.file
       FROM edge e LEFT JOIN node n ON n.vid = e.dst
       WHERE e.src = ? ORDER BY e.id`,
    )
    .all(Number(vid))
  const incoming = conn
    .prepare(
      `SELECT e.id, e.src, e.dst, e.type, e.origin, n.name, n.file
       FROM edge e LEFT JOIN node n ON n.vid = e.src
       WHERE e.dst = ? ORDER BY e.id`,
    )
    .all(Number(vid))
  return { out, in: incoming }
}

module.exports = { addNode, updateNode, removeNode, addEdge, updateEdge, removeEdge, manual, edgesOf }
