/**
 * ★ 按项目保存「工作台界面状态」（2026-12-13）
 *
 * 只存界面状态，⛔ 不存正文：
 *   · 当前节点
 *   · 右栏 tab（源码 / 仿写 / 笔记 / 白板）+ 当前 tab
 *   · 底部 tab + 是否收起
 *   · 左侧功能面板
 *   · 是否显示全部节点
 *
 * 正文一律由后端文件 / SQLite 负责；这里丢掉也只损失“界面没恢复”，不损失内容。
 */

import type { PanelKind } from './ribbonBus'

const PREFIX = 'astrolabe.workspace.v1:'

export type SavedLowerTab = 'detail' | 'path' | 'qa'

export type SavedPaneTab =
  | {
      kind: 'source'
      /** 对外唯一：`source:<vid>` 或 `source:<path>` */
      id: string
      nodeId?: number
      path?: string
      title: string
      line?: number | null
      /** 节点源码 / 文件源码；旧存档缺省按 node 处理 */
      sourceMode?: 'node' | 'file'
      }
  | {
      kind: 'imitation'
      id: string
      ref: string
      no: number
      node_vid: number
      name: string
      lang: string
      nodeName: string
    }
  | {
      kind: 'note'
      id: string
      ref: string
      nodeId: number
      title: string
    }
  | {
      kind: 'board'
      id: string
      boardId: string
      nodeId: number
      title: string
      focus?: string
    }
    | {
        kind: 'curate'
        id: 'curate'
        title: string
      }

export interface ProjectWorkspace {
  version: 1
  projectRef: string
  selectedVid: number | null
  paneTabs: SavedPaneTab[]
  activeTab: string
  lowerTab: SavedLowerTab
  panelCollapsed: boolean
  sidePanel: PanelKind | null
  showAllNodes: boolean
  /** ★ 源码 tab 是否由用户显式打开（节点右键“显示源码”） */
  sourceOpened: boolean
  savedAt: number
}

function keyOf(projectRef: string): string {
  return PREFIX + projectRef
}

export function readProjectWorkspace(projectRef: string): ProjectWorkspace | null {
  if (!projectRef) return null
  try {
    const raw = localStorage.getItem(keyOf(projectRef))
    if (!raw) return null
    const o = JSON.parse(raw) as ProjectWorkspace
    if (!o || o.version !== 1 || o.projectRef !== projectRef) return null
    if (!Array.isArray(o.paneTabs)) return null
    return o
  } catch {
    return null
  }
}

/** ★ 合并写入：多个组件各自保存自己那几个字段，不会互相覆盖。 */
export function writeProjectWorkspace(projectRef: string, patch: Partial<ProjectWorkspace>): void {
  if (!projectRef) return
  try {
    const prev = readProjectWorkspace(projectRef)
    const next: ProjectWorkspace = {
      version: 1,
      projectRef,
      selectedVid: prev?.selectedVid ?? null,
      paneTabs: prev?.paneTabs ?? [],
      activeTab: prev?.activeTab ?? '',
      lowerTab: prev?.lowerTab ?? 'detail',
      panelCollapsed: prev?.panelCollapsed ?? false,
      sidePanel: prev?.sidePanel ?? null,
      showAllNodes: prev?.showAllNodes ?? false,
      sourceOpened: prev?.sourceOpened ?? false,
      ...patch,
      savedAt: Date.now(),
    }
    localStorage.setItem(keyOf(projectRef), JSON.stringify(next))
  } catch {
    /* 隐私模式 / 存储不可用 ⇒ 静默降级 */
  }
}
