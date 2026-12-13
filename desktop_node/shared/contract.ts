/** 前后端唯一的契约：方法名、参数、返回值。后端用 JSDoc 引用 Handlers。 */

export interface Project {
  ref: string
  name: string
  root: string
  dataDir: string
  createdAt: string
}

/** 笔记五分类（固定枚举，与旧版一致） */
export type NoteKind = 'flash' | 'question' | 'confuse' | 'pitfall' | 'summary'

export interface NoteItem {
  ref: string
  nodeVid: number
  kind: string
  title: string
  mtime: number
}

export interface NoteDoc {
  meta: Record<string, string>
  body: string
}

export interface AppInfo {
  version: string
  dataDir: string
  electron: string
  node: string
}

export interface KindProgress {
  kind: string
  total: number
  covered: number
}

export interface WritingProgress {
  /** 参与统计的节点总数（不含目录） */
  nodes: number
  /** 有任意笔记的节点数 */
  noted: number
  /** 写过「小结」的节点数 */
  summary: number
  byKind: KindProgress[]
}

export interface CurateLogItem {
  id: number
  action: string
  target: string
  reason: string
  detail: string
  at: string
}

export interface CurateEdge {
  id: number
  src: number
  dst: number
  type: string
  origin: string
  name: string
  file: string
}

export interface CurateManual {
  nodes: number[]
  edges: number[]
  log: CurateLogItem[]
}

export interface CurateEdges {
  out: CurateEdge[]
  in: CurateEdge[]
}

export interface NodePatch {
  kind?: string
  name?: string
  file?: string
  line?: number
}

export interface SearchNoteHit {
  ref: string
  title: string
  kind: string
  nodeVid: number
  projectRef: string
  projectName: string
}

export interface SearchNodeHit {
  vid: number
  kind: string
  name: string
  qname: string
  file: string
  line: number
  projectRef: string
  projectName: string
}

export interface SearchResult {
  notes: SearchNoteHit[]
  nodes: SearchNodeHit[]
}

export interface BoardItem {
  id: string
  nodeVid: number
  name: string
  mtime: number
}

export interface BoardCard {
  id: string
  x: number
  y: number
  w: number
  h: number
  text: string
  /** 关联一篇笔记：双击卡片就打开它 */
  noteRef?: string
}

export interface BoardEdge {
  from: string
  to: string
  /** parent = 深入（实线箭头）；reference = 参见（虚线） */
  type: 'parent' | 'reference'
}

export interface BoardLayoutData {
  cards: BoardCard[]
  edges: BoardEdge[]
  canvas: { w: number; h: number }
}

export interface BoardDoc {
  id: string
  name: string
  layout: BoardLayoutData
}

export interface GraphNode {
  vid: number
  kind: string
  name: string
  qname: string
  file: string
  line: number
  /** parsed = 解析产物；manual = 人手补的 */
  origin: string
}

export interface GraphEdge {
  id: number
  from: number
  to: number
  type: string
  origin: string
}

export interface Graph {
  nodes: GraphNode[]
  edges: GraphEdge[]
  rev: number
}

export interface SourceFile {
  items: string[]
}

export interface SourceText {
  text: string
  lang: string
}

export interface ParseReport {
  nodes: number
  edges: number
  files: number
}

export interface ExtCount {
  ext: string
  n: number
}

export interface ScanResult {
  root: string
  files: number
  byExt: ExtCount[]
  otherFiles: number
  otherByExt: ExtCount[]
  elapsedMs: number
}

/** 仿写：一个节点下的多份默写 / 重写代码卡 */
export interface ImitationItem {
  id: string
  nodeVid: number
  title: string
  ext: string
  mtime: number
}

export interface ImitationDoc {
  id: string
  title: string
  ext: string
  text: string
}

export interface Api {
  'window.minimize': () => void
  'window.toggleMaximize': () => void
  'window.close': () => void

  'dialog.pickDirectory': () => string | null
  'shell.openDataDir': () => void
  'fs.scan': (root: string) => ScanResult
  'projects.createBlank': (name: string) => Project

  'projects.list': () => Project[]
  'projects.add': (root: string) => Project
  'projects.remove': (ref: string) => void

  'search': (q: string, projectRef?: string) => SearchResult

  'curate.addNode': (projectRef: string, patch: NodePatch & { name: string }, reason: string) => { vid: number }
  'curate.updateNode': (
    projectRef: string,
    vid: number,
    patch: NodePatch,
    reason: string,
  ) => { vid: number; oldVid: number }
  'curate.removeNode': (projectRef: string, vid: number, reason: string) => { removed: number; edges: number }
  'curate.addEdge': (
    projectRef: string,
    from: number,
    to: number,
    type: string,
    reason: string,
  ) => { id: number }
  'curate.updateEdge': (projectRef: string, id: number, type: string, reason: string) => { id: number }
  'curate.removeEdge': (projectRef: string, id: number, reason: string) => { removed: number }
  'app.info': () => AppInfo
  'progress.writing': (projectRef: string) => WritingProgress
  'curate.manual': (projectRef: string) => CurateManual
  'curate.edgesOf': (projectRef: string, vid: number) => CurateEdges

  'notes.list': (projectRef: string, nodeVid?: number) => NoteItem[]
  'notes.get': (projectRef: string, ref: string) => NoteDoc
  'notes.save': (
    projectRef: string,
    ref: string,
    body: string,
    title?: string,
    nodeVid?: number,
    kind?: NoteKind,
  ) => NoteItem
  'notes.remove': (projectRef: string, ref: string) => void

  'boards.list': (projectRef: string, nodeVid: number) => BoardItem[]
  'boards.get': (projectRef: string, id: string) => BoardDoc
  'boards.create': (projectRef: string, nodeVid: number, name: string) => BoardItem
  'boards.save': (projectRef: string, id: string, layout: BoardLayoutData, name?: string) => BoardItem
  'boards.remove': (projectRef: string, id: string) => void

  'imitation.list': (projectRef: string, nodeVid: number) => ImitationItem[]
  'imitation.get': (projectRef: string, id: string) => ImitationDoc
  'imitation.create': (projectRef: string, nodeVid: number, ext: string) => ImitationItem
  'imitation.save': (projectRef: string, id: string, text: string, title?: string) => ImitationItem
  'imitation.remove': (projectRef: string, id: string) => void

  'graph.nodes': (projectRef: string) => GraphNode[]
  'graph.full': (projectRef: string) => Graph
  'project.parse': (projectRef: string) => ParseReport
  'source.tree': (projectRef: string) => SourceFile
  'source.read': (projectRef: string, relPath: string) => SourceText
}

export type Handlers = {
  [K in keyof Api]: (
    ...args: Parameters<Api[K]>
  ) => ReturnType<Api[K]> | Promise<ReturnType<Api[K]>>
}

/** 后端实现的那部分（窗口控制、目录选择、解析调度由 Electron 主进程自己处理） */
export type BackendHandlers = Omit<
  Handlers,
  `window.${string}` | 'project.parse' | 'dialog.pickDirectory' | 'shell.openDataDir'
>
