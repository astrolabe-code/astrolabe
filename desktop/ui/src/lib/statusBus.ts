/**
 * ★★ 状态栏专用消息总线
 *
 * 设计口径（所有者 2026-12-09）：
 * 「组件主动发消息给状态栏就行」
 *
 * ⚠ 这里只放**普通状态数据**：
 *   · 不放 JSX
 *   · 不放 ref / version bridge
 *   · 不参与 UI 布局注册
 *
 * 拥有信息的组件 publish，AppStatusBar 只 subscribe。
 */

export interface WorkbenchStatus {
  projectName?: string
  projectRef?: string
  parseState?: string
  parseError?: string
  nodeLabel?: string
  nodeVid?: number
  nodeKind?: string
  nodePath?: string
}

export interface CaretStatus {
  line: number
  column: number
  language: string
  /** 当前文件内容编码（跟随展示内容） */
  encoding?: string
  /** 当前文件换行符（跟随展示内容） */
  eol?: string
  /** 当前编辑器实例标识；切 tab 时避免旧实例清掉新状态 */
  owner?: string
  /** 当前文件路径 / 笔记标题 */
  name?: string
}

export interface AiStatus {
  state: 'checking' | 'ready' | 'unconfigured' | 'unavailable'
  label: string
  detail: string
  provider?: string
  model?: string
  latencyMs?: number
}

export interface StatusSnapshot {
  workbenchStatus?: WorkbenchStatus
  caretStatus?: CaretStatus
  aiStatus?: AiStatus
  refreshAiStatus?: () => void
}

let current: StatusSnapshot = {}
const listeners = new Set<() => void>()

function emit() {
  listeners.forEach((l) => l())
}

/** useSyncExternalStore 的 subscribe */
export function subscribeStatus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** useSyncExternalStore 的 getSnapshot —— 必须返回稳定引用 */
export function getStatusSnapshot(): StatusSnapshot {
  return current
}

export function patchStatus(patch: Partial<StatusSnapshot>) {
  current = { ...current, ...patch }
  emit()
}

export function clearStatus(keys: (keyof StatusSnapshot)[]) {
  const next = { ...current }
  keys.forEach((k) => delete next[k])
  current = next
  emit()
}

/** 项目 / 解析状态 / 当前节点 */
export function publishWorkbenchStatus(status: WorkbenchStatus) {
  patchStatus({ workbenchStatus: status })
}

export function clearWorkbenchStatus() {
  clearStatus(['workbenchStatus'])
}

/** 光标位置 / 语言 / 文件名 */
export function publishCaretStatus(status: CaretStatus) {
  patchStatus({ caretStatus: status })
}

/**
 * 清光标状态。
 * ⚠ 传 owner 时只清自己的，避免切 tab 时旧编辑器清掉新编辑器状态。
 */
export function clearCaretStatus(owner?: string) {
  const exists = current.caretStatus
  if (!exists) return
  if (owner && exists.owner !== owner) return
  clearStatus(['caretStatus'])
}

/** AI 状态 */
export function publishAiStatus(status: AiStatus) {
  patchStatus({ aiStatus: status })
}

export function registerRefreshAiStatus(fn: () => void) {
  patchStatus({ refreshAiStatus: fn })
}

export function requestAiStatusRefresh() {
  current.refreshAiStatus?.()
}

export function clearAiStatus() {
  clearStatus(['aiStatus', 'refreshAiStatus'])
}
