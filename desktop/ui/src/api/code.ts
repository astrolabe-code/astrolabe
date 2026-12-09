/** ★ 代码展示的数据形状（与 `desktop/sidecar/source.py` 一一对应） */
export interface FileTreeNode {
  name: string
  /** 相对项目根的路径，用 `/` 分隔 */
  path: string
  type: 'dir' | 'file'
  children?: FileTreeNode[]
}

export interface FileTreeData {
  items: FileTreeNode[]
  /** 节点数/深度到上限 ⇒ 界面提示"只显示了一部分" */
  truncated: boolean
}

export interface SourceFile {
  path: string
  /** ★ snapshot 的文件类型：text / binary / skipped */
  kind?: 'text' | 'binary' | 'skipped'
  text: string
  lines: number
  /** 语言标识（'' = 纯文本），前端据此动态加载 CodeMirror 语言包 */
  lang: string
  size: number
  encoding: string
  /** ★ 二进制文件的 base64 内容（kind='binary'） */
  blob_b64?: string
  mime?: string
  skip_reason?: string
}

/** ★ 按后缀猜语言（与 sidecar/source.py 的 LANG_BY_EXT 对齐常用项） */
const LANG_BY_EXT: Record<string, string> = {
  py: 'python', pyi: 'python',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  java: 'java', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  go: 'go', rs: 'rust', php: 'php', rb: 'ruby',
  cs: 'csharp', swift: 'swift', kt: 'kotlin', kts: 'kotlin',
  sql: 'sql', json: 'json', jsonc: 'json',
  md: 'markdown', markdown: 'markdown',
  yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini',
  html: 'html', htm: 'html', vue: 'html', xml: 'xml',
  css: 'css', scss: 'css', less: 'css',
  sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'shell',
}

export function langFromPath(path: string): string {
  const ext = (path.split('.').pop() || '').toLowerCase()
  return LANG_BY_EXT[ext] || ''
}

/** ★★★ 卡片 id：必须带项目，各项目裸 noteRef 会重复（D139） */
export const cardId = (projectRef: string, ref: string) => `note:${projectRef}/${ref}`

/** 一张卡在链上的关系（parent = 深入；links = 参见/引用） */
export interface CardLink {
  parent: string | null
  links: string[]
  children: string[]
}

/** 白板要显示的卡片元信息（可跨节点 / 跨项目） */
export interface CardInfo {
  id: string
  ref: string
  project_ref: string
  project: string
  title: string
  kind: string
  node: string
  node_vid: number
}

/** 跨项目搜索（复用 /api/search/）返回的一张笔记 */
export interface CardSearchHit {
  ref: string
  no: number
  title: string
  kind: string
  node: string
  node_vid: number
  snippet: string
  project: string
  project_ref: string
}

/** 跨项目搜索返回的一个代码节点 */
export interface NodeSearchHit {
  vid: number
  uid?: string
  name: string
  qname: string
  rel_path: string
  line: number
  kind: string
  lang?: string
  signature?: string
  origin?: string
  project: string
  project_ref: string
}
