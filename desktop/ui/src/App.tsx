import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'

import QuickNote from './pages/notes/QuickNote'
import PersonalBar from './components/PersonalBar'
import CommandPalette from './components/CommandPalette'
import PersonalHome from './pages/home/PersonalHome'
import SettingsPage from './pages/settings/SettingsPage'
import Ribbon from './components/Ribbon'
import RibbonPanel from './components/RibbonPanel'
import WorkbenchShell from './components/layout/WorkbenchShell'
import AppStatusBar from './components/layout/AppStatusBar'
import type { PanelKind } from './lib/ribbonBus'
import { patchRibbon, clearRibbon, ribbonActions, subscribeRibbon } from './lib/ribbonBus'
import { readProjectWorkspace, writeProjectWorkspace } from './lib/workspaceState'

/** ★★ 图谱页懒加载 —— G6 是大件，只在打开图谱时才下载 ⚠ */
const ProjectGraphPage = lazy(() => import('./pages/graph/ProjectGraphPage'))

/**
 * ★★★ 个人版路由表（2026-11-05 从"双模式"里拆出来）
 *
 * 这里**只有个人版的路由**：项目 → 图谱 → 笔记；设置；回收站。
 * ⛔ 没有首页营销页、登录/注册、搜索页、用户空间、管理、邀请
 *   —— 个人版只有你一个人用，那些东西没有对象。
 *
 * ⚠ 与网页版的关系：**没有关系**。网页版的路由在 `frontend/src/App.tsx`，
 *    改那边不会影响这里（反之亦然）。
 */
/** 从 `/p/<ref>/...` 取项目 ref；首页为空 */
function projectRefFromPath(pathname: string): string {
  const m = pathname.match(/^\/p\/([^/]+)/)
  return m ? decodeURIComponent(m[1]) : ''
}

export default function App() {
  const location = useLocation()
  const workspaceProjectRef = projectRefFromPath(location.pathname)
  const [panel, setPanel] = useState<PanelKind | null>(
    () => readProjectWorkspace(workspaceProjectRef)?.sidePanel ?? null,
  )
    /** ★ 全局底部 Panel 可见性（VSCode Ctrl+J） */
    const [panelCollapsed, setPanelCollapsed] = useState(
      () => readProjectWorkspace(workspaceProjectRef)?.panelCollapsed ?? false,
    )
    const panelView = useSyncExternalStore(subscribeRibbon, () => ribbonActions().panelView)
  /** 记住最后打开的侧栏，供拖边缘展开时恢复 */
  const lastPanelRef = useRef<PanelKind>('explorer')
  const panelRef = useRef<PanelKind | null>(panel)
  panelRef.current = panel

  /** ★ 切换项目时恢复该项目自己的工作台状态；同项目内编辑照常保存。 */
  const [workspaceLoadedFor, setWorkspaceLoadedFor] = useState(workspaceProjectRef)
  useEffect(() => {
    if (workspaceLoadedFor === workspaceProjectRef) return
    const ws = readProjectWorkspace(workspaceProjectRef)
    const savedPanel = ws?.sidePanel ?? null
    setPanel(savedPanel)
    if (savedPanel) lastPanelRef.current = savedPanel
    setPanelCollapsed(ws?.panelCollapsed ?? false)
    setWorkspaceLoadedFor(workspaceProjectRef)
  }, [workspaceProjectRef, workspaceLoadedFor])

  useEffect(() => {
    if (workspaceLoadedFor !== workspaceProjectRef || !workspaceProjectRef) return
    writeProjectWorkspace(workspaceProjectRef, { sidePanel: panel, panelCollapsed })
  }, [workspaceProjectRef, workspaceLoadedFor, panel, panelCollapsed])

  /** ★ 统一关闭侧栏。 */
  const closeSideBar = useCallback(() => {
    setPanel(null)
  }, [])

  const togglePanel = (k: PanelKind) => {
    const cur = panelRef.current
    if (cur === k) {
      closeSideBar()
      return
    }
    lastPanelRef.current = k
    setPanel(k)
  }

      // ★ VSCode 风格布局快捷键：Ctrl+B 侧栏，Ctrl+J 下方面板。
  useEffect(() => {
    patchRibbon({ closePanel: closeSideBar })
  }, [])

  useEffect(() => {
    patchRibbon({
      // ★ 单向动作：打开图谱后调用 SplitPane 注册的拉满函数。
      maximizeCanvasFullscreen: () => {
        lastPanelRef.current = 'graph'
        setPanel('graph')
        // 等面板展开完成，避免 collapsed 恢复逻辑覆盖拉满尺寸。
        window.setTimeout(() => ribbonActions().maximizeSideBar?.(), 0)
        },
    })
    return () => clearRibbon(['maximizeCanvasFullscreen'])
  }, [])

    // ★ 顶栏布局按钮 / Ctrl+B 用：侧栏状态由 App 持有。
    useEffect(() => {
      patchRibbon({
        sideBarVisible: !!panel,
        toggleSideBar: () => {
          if (panelRef.current) closeSideBar()
          else setPanel(lastPanelRef.current)
        },
        panelCollapsed,
        togglePanel: () => setPanelCollapsed((v) => !v),
        openPanel: (kind) => {
          lastPanelRef.current = kind
          setPanel(kind)
        },
      })
      }, [panel, panelCollapsed])


      // ★ VSCode 风格布局快捷键：Ctrl+B 侧栏，Ctrl+J 下方面板。
    useEffect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey)) return
        const k = e.key.toLowerCase()
        if (k === 'b') {
          const target = e.target as HTMLElement | null
          if (target?.closest?.('.milkdown-editor')) return
          e.preventDefault()
          ribbonActions().toggleSideBar?.()
        } else if (k === 'j') {
          e.preventDefault()
          ribbonActions().togglePanel?.()
        }
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [])

    useEffect(() => () => clearRibbon(['sideBarVisible', 'toggleSideBar', 'panelCollapsed', 'togglePanel', 'openPanel']), [])

  /** 图谱页懒加载 + 统一 fallback（项目内所有路由共用） */
  const graphRoute = useMemo(
    () => (
      <Suspense
        fallback={
          <div className="faint" style={{ padding: 48, textAlign: 'center', fontSize: 13 }}>
            正在加载图谱引擎…
          </div>
        }
      >
        <ProjectGraphPage />
      </Suspense>
    ),
    [],
  )

  return (
    /* ★★ 根层锁死一屏：⛔ 窗口本身不再滚动（否则标题栏会被滚走、
       最右侧还会露出一条 Win11 滚动条滑块）。滚动下放到内容区 div。 */
    <div
      style={{
        height: '100dvh',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <PersonalBar />
      <CommandPalette />
      {/* ★ 「写一笔」只在首页出现：进项目后已经能看到节点，用标签栏的 ＋ 新建即可 */}
      {location.pathname === '/' && <QuickNote />}

        {/* ★★★ 工作台外壳：活动栏（固定 48）/ 侧边栏（可拖）/ 内容区。
            · 语义集中在 WorkbenchShell，页面只负责路由
            · 活动栏不可拖 ⇒ 普通 div；只有侧栏那条线用 SplitPane */}
        <WorkbenchShell
          key={workspaceProjectRef || 'home'}
          activityBar={<Ribbon active={panel} onToggle={togglePanel} />}
          sideBar={panel ? <RibbonPanel kind={panel} onClose={closeSideBar} /> : null}
          onSideBarCollapsedChange={(next, side) => {
            // 右侧被拖到极限：不做状态切换，只保留当前面板。
            if (side === 'right') return
            if (next) closeSideBar()
            else setPanel(lastPanelRef.current)
          }}
          panel={panelView ?? null}
          panelCollapsed={panelCollapsed}
          onPanelCollapsedChange={setPanelCollapsed}
          sideBarStorageKey={
            workspaceProjectRef
              ? `astrolabe.workbench.sideBarWidth.v3:${workspaceProjectRef}`
              : 'astrolabe.workbench.sideBarWidth.v2'
          }
          panelStorageKey={
            workspaceProjectRef
              ? `astrolabe.workbench.panelHeight.v2:${workspaceProjectRef}`
              : 'astrolabe.workbench.panelHeight.v1'
          }
          >
      <Routes>
        <Route path="/" element={<PersonalHome />} />

        {/* ★★★ 项目内的所有页面都走图谱页（原「节点列表页」已删除）：
            · 节点列表 → 侧栏「节点」分组
            · 笔记 / 白板 → 右栏正文区
            ⛔ 不再有第二个页面骨架 */}
        <Route path="/p/:projectRef" element={graphRoute} />
        <Route path="/p/:projectRef/graph" element={graphRoute} />
        <Route path="/p/:projectRef/settings" element={<SettingsPage />} />
        <Route path="/p/:projectRef/board/:boardId" element={graphRoute} />
        <Route path="/p/:projectRef/notes/new" element={graphRoute} />
        <Route path="/p/:projectRef/notes/:noteId/edit" element={graphRoute} />
        <Route path="/p/:projectRef/notes/:noteId" element={graphRoute} />

        <Route path="/me/settings" element={<SettingsPage />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
        </WorkbenchShell>

      <AppStatusBar />
    </div>
  )
}
