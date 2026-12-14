import type { MutableRefObject, ReactNode } from 'react'
import type { CodeData } from './codeData'

/**
 * ★★ ribbon ↔ 当前工作区的轻量桥接
 *
 * Obsidian 的左侧 ribbon 是全局的，但按钮作用在「当前活动的编辑器」上。
 * 这里用一个模块级 store：CodeWorkspace / NoteSection / 图谱页挂载时
 * 各自注册自己能做的事，ribbon 用 useSyncExternalStore 读取即可。
 * ⛔ 不引入状态管理库、不层层传 props。
 */
export interface RibbonActions {
  projectRef?: string
  activePath?: string
  copy?: () => void
  toggleImmersive?: () => void
  toggleFullscreen?: () => void
  maximizeCanvasFullscreen?: () => void
  /** ★ 当前选中节点的 vid（ProjectPage 注册；思考面板新建白板用）⚠ */
  currentNodeVid?: number
  /** ★ 全局「选中节点」入口（图谱页注册；侧栏节点列表点一行时调用） */
  selectNode?: (vid: number) => void
    /** ★ 侧栏「仿写」分组点一个文件 ⇒ 右栏代码区打开它（meta 由后端返回） */
    openImitation?: (meta: {
      ref: string
      no: number
      name: string
      lang: string
      node_vid: number
    }) => void
    /** ★ 侧栏重命名了仿写 ⇒ 右栏 tab 同步改名 */
    imitationRenamed?: (ref: string, name: string, lang: string) => void
    /** ★ 侧栏删除了仿写 ⇒ 右栏关掉对应 tab */
    imitationDeleted?: (ref: string) => void
    /** ★ 侧栏点一篇笔记 / 新建笔记 ⇒ 右栏 tab 里打开（和仿写同一套） */
      openNote?: (spec: { ref?: string; nodeId: number; title?: string }) => void
    /** ★ 目录点源码文件 / 节点右键显示源码 ⇒ 右栏源码 tab */
      openSource?: (spec: {
        path: string
        title?: string
        line?: number | null
        /** node = 按节点 vid 独立的源码 tab；file = 固定文件 tab */
        sourceMode?: 'node' | 'file'
        /** sourceMode=node 时必填：节点 vid */
        nodeId?: number
      }) => void
    /** ★ 侧栏点一块白板 / 新建白板 ⇒ 右栏 tab 里打开 */
    openBoard?: (spec: { boardId: string; nodeId: number; title?: string; focus?: string }) => void
    /** ★ 在当前选中节点新建白板，并在右栏 tab 打开 */
    createBoard?: () => void
    /** ★ 白板列表重命名 ⇒ 更新右栏 tab 标题 */
    boardRenamed?: (boardId: string, name: string) => void
    /** ★ 侧栏删除白板 ⇒ 关闭右栏对应 tab */
    closePaneTab?: (id: string) => void
  /** ★ 白板打开时由 App 注册：收起左侧功能面板 */
  closePanel?: () => void
  createNote?: () => void
  openPath?: (path: string) => void
  /** ★ 图谱页共享的文件树/源码数据（RibbonPanel 的目录面板要用）⚠ */
  codeData?: CodeData
  /** ★ 图谱页注册的可视化面板；左侧 ribbon 的「图谱」按钮显示它 */
  graphView?: ReactNode
  /** ★ 图谱面板标题区的业务工具（改图 / 学习路径等） */
  graphTools?: ReactNode
  /** ★ 全局底部 Panel 内容（RightSidebar 注册；WorkbenchShell 渲染） */
  panelView?: ReactNode
  /** ★ 全局 Panel 内容 ref + 版本号：避免注册 JSX 导致 App 重渲染循环 */
  panelViewRef?: MutableRefObject<ReactNode>
  panelVersion?: number
  /** ★ 命令面板入口（CommandPalette 注册；顶栏按钮调用） */
  openCommandPalette?: () => void
  /** ★ 布局控制（App / RightSidebar 注册，顶栏按钮调用） */
  toggleSideBar?: () => void
  sideBarVisible?: boolean
  togglePanel?: () => void
  panelCollapsed?: boolean
  /** ★ 画布全屏：SplitPane 注册，App 调用；无条件把左侧分栏拖到最大 */
  maximizeSideBar?: () => void
  /** ★ 菜单栏动作 */
  openPanel?: (kind: PanelKind) => void
  refreshGraph?: () => void
  saveNote?: () => void
  toggleNoteMode?: () => void
  toggleOutline?: () => void
  panelTab?: string
  setPanelTab?: (tab: string) => void
  }

let current: RibbonActions = {}
const listeners = new Set<() => void>()

function emit() {
  listeners.forEach((l) => l())
}

export function patchRibbon(patch: Partial<RibbonActions>) {
  current = { ...current, ...patch }
  emit()
}

export function clearRibbon(keys: (keyof RibbonActions)[]) {
  const next = { ...current }
  keys.forEach((k) => delete next[k])
  current = next
  emit()
}

export function ribbonActions(): RibbonActions {
  return current
}

export function subscribeRibbon(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export type PanelKind = 'search' | 'explorer' | 'graph'
