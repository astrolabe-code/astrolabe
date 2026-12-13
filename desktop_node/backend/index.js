const store = require('./store')
const notes = require('./notes')
const boards = require('./boards')
const imitation = require('./imitation')
const source = require('./source')
const scan = require('./scan')
const search = require('./search')
const curate = require('./curate')
const progress = require('./progress')

/** @type {import('../shared/contract').BackendHandlers} */
const handlers = {
  'fs.scan': (root) => scan.scanDir(root),
  'projects.createBlank': (name) => store.createBlank(name),
  'projects.list': () => store.readProjects(),
  'projects.add': (root) => store.addProject(root),
  'projects.remove': (ref) => store.removeProject(ref),

  'search': (q, projectRef) => search.search(q, projectRef),
  'notes.list': (ref, nodeVid) => notes.list(ref, nodeVid),
  'notes.get': (ref, noteRef) => notes.get(ref, noteRef),
  'notes.save': (ref, noteRef, body, title, nodeVid, kind) =>
    notes.save(ref, noteRef, body, title, nodeVid, kind),
  'notes.remove': (ref, noteRef) => notes.remove(ref, noteRef),

  'boards.list': (ref, nodeVid) => boards.list(ref, nodeVid),
  'boards.get': (ref, id) => boards.get(ref, id),
  'boards.create': (ref, nodeVid, name) => boards.create(ref, nodeVid, name),
  'boards.save': (ref, id, layout, name) => boards.save(ref, id, layout, name),
  'boards.remove': (ref, id) => boards.remove(ref, id),

  'imitation.list': (ref, nodeVid) => imitation.list(ref, nodeVid),
  'imitation.get': (ref, id) => imitation.get(ref, id),
  'imitation.create': (ref, nodeVid, ext) => imitation.create(ref, nodeVid, ext),
  'imitation.save': (ref, id, text, title) => imitation.save(ref, id, text, title),
  'imitation.remove': (ref, id) => imitation.remove(ref, id),

  'graph.nodes': (ref) => store.graphNodes(ref),
  'graph.full': (ref) => {
    const conn = store.db(ref)
    return {
      nodes: conn.prepare('SELECT vid, kind, name, qname, file, line, origin FROM node').all(),
      edges: conn
        .prepare('SELECT id, src AS "from", dst AS "to", type, origin FROM edge')
        .all(),
      rev: 0,
    }
  },

  'curate.addNode': (ref, patch, reason) => curate.addNode(ref, patch, reason),
  'curate.updateNode': (ref, vid, patch, reason) => curate.updateNode(ref, vid, patch, reason),
  'curate.removeNode': (ref, vid, reason) => curate.removeNode(ref, vid, reason),
  'curate.addEdge': (ref, from, to, type, reason) => curate.addEdge(ref, from, to, type, reason),
  'curate.updateEdge': (ref, id, type, reason) => curate.updateEdge(ref, id, type, reason),
  'curate.removeEdge': (ref, id, reason) => curate.removeEdge(ref, id, reason),
  'app.info': () => ({
    version: require('../package.json').version,
    dataDir: store.dataDir,
    electron: process.versions.electron || '',
    node: process.versions.node,
  }),
  'progress.writing': (ref) => progress.writing(ref),
  'curate.manual': (ref) => curate.manual(ref),
  'curate.edgesOf': (ref, vid) => curate.edgesOf(ref, vid),
  'source.tree': (ref) => source.tree(ref),
  'source.read': (ref, relPath) => source.read(ref, relPath),
}

module.exports = { handlers, init: store.init }
