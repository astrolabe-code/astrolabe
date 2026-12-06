import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ChevronDown,
  ChevronUp,
  List,
  Loader2,
  Maximize2,
  Minimize2,
  Route,
  Search,
  Trash2,
  Workflow,
  X,
  GitBranch,
} from 'lucide-react'
import type { GraphNode } from '../../lib/mergeGraph'
import { errorMessage } from '../../api/errors'
import { langFromPath } from '../../api/code'
import { personalApi } from '../../api/personal'
import { useAutoSave } from '../../lib/useAutoSave'
import CuratePanel from './CuratePanel'
import { useFullGraph } from '../../query/graph'
import { useProject } from '../../query/projects'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { getMeteors } from '../../lib/uiPrefs'
import {
  useAppendToPath,
  useReadingPath,
  useRemoveFromPath,
  useReplacePath,
} from '../../query/readingPath'
import AppLayout from '../../components/AppLayout'
import { PageBar, RailButton } from '../../components/PageBar'
import SplitPane from '../../components/SplitPane'
import { FileCode2 } from 'lucide-react'
import { patchRibbon, clearRibbon } from '../../lib/ribbonBus'
import Button from '../../components/ui/Button'
import EmptyState from '../../components/ui/EmptyState'
import GraphCanvas from './GraphCanvas'
import RightSidebar from './RightSidebar'
import DetailPane from '../project/DetailPane'
import { useCodeData } from '../code/useCodeData'
import LearningPathPanel from './LearningPathPanel'

/**
 * ★ 图谱页（`D98` · AntV G6 · `D105` 学习路径 · `D107` 健壮性）
 *
 * ## ★★ `D105`：初始只画一小批
 *
 * ```
 * ★★ 初始批量 = 学习路径的前 N 个（* N 视画布大小，* 12~24）✅
 *   · · ★ 没有路径 ⇒* 回落按**度数**排序，* 并提示作者还没排路径 ⚠
 * ★★ 「加载更多」= 沿顺序再取一批；* 「显示全部」留给要全图的人 ✅
 * ★★ 边只画两端都在已展示集合里的（* 否则出悬挂边）✅
 * ```
 *
 * ## ★★ `D107`：失效 vid 不卡站
 *
 * ```
 * ★★ 路径里有节点已不在图里 ⇒* 顶部提示 + 「一键清理」，* ⛔ 不自动删 ✅
 * ★★ 搜索定位到未展示的节点 ⇒* 先把它加进视图，* ⛔ 不静默失败 ✅
 * ```
 */
// ★ 类型名与颜色统一来自 `lib/kindLabel`（⛔ 页面里不再另写一份）

/** ★ `D105`：按画布面积算初始批量（* 12~24）⚠ */
function initialBatch() {
  // ★★ 节点直径 28 ⇒ 一屏放不下太多（* 十几个就满，* 再多必然挤）⚠
  const area = (window.innerWidth || 1280) * (window.innerHeight || 720)
  return Math.max(10, Math.min(16, Math.round(area / 60000)))
}


// ★★★ **稳定的空数组**（`B234`/`D105`）——* `|| []` 每次渲染都是新引用 ⇒
//   * `pathVids`/`orderVids`/`view` 全变 ⇒* `GraphCanvas` 被反复重建 ⇒
//   * 布局、流星、阶段通知**全部被打断**（* 实测踩到）⚠
const EMPTY_ITEMS: import('../../api/types').ReadingPathItem[] = []
const EMPTY_VIDS: number[] = []

export default function ProjectGraphPage() {
  const { projectRef = '' } = useParams<{ projectRef: string }>()
  const graph = useFullGraph(projectRef)
  const project = useProject(projectRef)
  const pathQ = useReadingPath(projectRef)
  const append = useAppendToPath(projectRef)
  const removeFromPath = useRemoveFromPath(projectRef)
  const replace = useReplacePath(projectRef)
  // ★★★ 2026-11-05：个人版**没有"用户设置"**（那是网页版账号体系的东西）
  //   ⇒ 流星参数用固定值（与网页版的默认档一致）
  const meteorSpeed = 0.005 // ×1000 存储的那个 5，换算成 0.005
  const meteorSizeRatio = 0.25 // 25%
  const nodeSizePx = 14

  // ★★ 焦点节点：URL 的 `?node=<vid>` 优先；没带时用**默认节点**（第一个）
  //   ⇒ 所有进入图谱的路径都有焦点（它 + 直接邻居），shownCount 一次确定，
  //     ⛔ 不会出现「先渲染15个再切换」导致的建图两次 ⚠
  const [sp] = useSearchParams()
  const location = useLocation()
  /**
   * ★ 笔记 / 白板现在都在**本页右栏**打开（原 ProjectPage 已删除）。
   *   URL 决定框里显示什么：阅读 / 编辑 / 新建 / 白板。
   */
  const noteView = (() => {
    const p = location.pathname
    if (!p.includes('/notes/')) return null
    const noteId = decodeURIComponent(p.split('/notes/')[1]?.replace(/\/edit$/, '') ?? '')
    if (p.endsWith('/notes/new')) return { mode: 'edit' as const, ref: null as string | null }
    if (/\/notes\/[^/]+\/edit$/.test(p)) return { mode: 'edit' as const, ref: noteId || null }
    return { mode: 'read' as const, ref: noteId || null }
  })()
  const noteNodeId = Number(sp.get('node') || 0)
  const noteParent = sp.get('parent') || ''
  const boardView = (() => {
    const mm = location.pathname.match(/\/board\/([^/]+)$/)
    if (!mm) return null
    return {
      boardId: decodeURIComponent(mm[1]),
      nodeId: Number(sp.get('node') || 0),
      focus: sp.get('focus') || undefined,
    }
  })()
  const urlVid = Number(sp.get('node') || 0) || null
  const navigate = useNavigate()

  /** 有效焦点：URL 有就用 URL 的；没有则 g 加载后设为默认第一个节点 */
  const [defaultFocusVid, setDefaultFocusVid] = useState<number | null>(null)
  const deepVid = urlVid ?? defaultFocusVid

  const [selectedVid, setSelectedVid] = useState<number | null>(urlVid)
  // ★★ `D104`：* 流星轨迹开关（* 默认开；* 嫌吵能关）⚠
  // ★ 默认跟用户设置走；* 工具栏开关只是本次会话的临时覆盖 ⚠
  // ★ 流星开关来自「设置 → 外观」（`lib/uiPrefs`）；图谱页不再提供开关 ⚠
  const [meteors] = useState(() => getMeteors())
  const [focusVid, setFocusVid] = useState<number | null>(null)
  const [q, setQ] = useState('')
  // ★★ `D105`：* 已展示多少个（* null = 还没初始化 ⇒* 用 initialBatch()）
  const [shownCount, setShownCount] = useState<number | null>(null)
  // ★★★ 2026-11-05：**「显示全部」是开关**（所有者：「再点击一次要恢复没点显示全部之前显示的节点」）
  const [showAllNodes, setShowAllNodes] = useState(false)
  // ★ 代码工作区
  const beforeShowAllRef = useRef<number | null>(null)
  const [pathOpen, setPathOpen] = useState(false)
  const [learnPathOpen, setLearnPathOpen] = useState(false)
  /** ★★ 改图抽屉（个人版核心兜底能力）⚠ */
  const [curateOpen, setCurateOpen] = useState(false)
  // ★ 搜索胶囊是否展开
  const [searchOpen, setSearchOpen] = useState(false)
  // ★ 画布全屏（* 形似 code_network：右上角圆形按钮，* 全屏时隐藏右侧面板）⚠
  const [fullscreen, setFullscreen] = useState(false)
  // ★★ 写作区全屏（* 与图全屏**互斥**）——* 右侧面板占满整个主区 ⚠
  const [panelFull, setPanelFull] = useState(false)
  /** ★ 右侧写作面板被拖到边缘收起（与写作全屏是两种不同状态） */
  const [writingCollapsed, setWritingCollapsed] = useState(false)
  // ★★ 画布全屏交给全局 ribbon 的 ⋮ 菜单
  useEffect(() => {
    patchRibbon({
      projectRef,
      toggleCanvasFullscreen: () => {
        setPanelFull(false)
        setWritingCollapsed(false)
        setFullscreen((v) => !v)
      },
    })
    return () => clearRibbon(['toggleCanvasFullscreen'])
  }, [projectRef])

  // ★★★ **移动端响应式**（* 窄屏 ⇒ 单列 + 写作区抽屉）⚠
  const isNarrow = useMediaQuery('(max-width: 900px)')
  // ★★★ 移动端 = **上下式**（* 照原型：图在上、* 写作区在下）⚠
  //   · · ★ 可**上下拖拽**调高度（* 抓手条 / 标题区，* 25%~85%）✅
  //   · · ★ 可**收起**（* 高度 0 + 过渡动画）；* 选中节点自动展开 ✅
  const [panelPct, setPanelPct] = useState(62)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [panelDragging, setPanelDragging] = useState(false)
  const gripRef = useRef<{ startY: number; startPct: number } | null>(null)
  // ★★ 拖拽过就不能再触发 onClick（* 否则松手瞬间被当点击 ⇒ 面板收起）⚠
  const didDragRef = useRef(false)

  const onGripDown = (e: React.PointerEvent) => {
    e.preventDefault()
    didDragRef.current = false
    if (panelCollapsed) {
      setPanelCollapsed(false)
      gripRef.current = { startY: e.clientY, startPct: panelPct }
    } else {
      gripRef.current = { startY: e.clientY, startPct: panelPct }
    }
    setPanelDragging(true)
    window.addEventListener('pointermove', onGripMove)
    window.addEventListener('pointerup', onGripUp)
  }
  const onGripMove = (e: PointerEvent) => {
    if (!gripRef.current) return
    // 移动超过 3px 才算拖拽（* 避免手抖被当点击）
    if (Math.abs(e.clientY - gripRef.current.startY) > 3) didDragRef.current = true
    const h = mainRef.current?.clientHeight ?? window.innerHeight
    const d = ((gripRef.current.startY - e.clientY) / h) * 100
    // ★★ 上限 **100%**（* 所有者：「向上提升可以把图谱高度挤没的」）⚠
    setPanelPct(Math.min(100, Math.max(15, gripRef.current.startPct + d)))
  }
  const onGripUp = () => {
    gripRef.current = null
    setPanelDragging(false)
    window.removeEventListener('pointermove', onGripMove)
    window.removeEventListener('pointerup', onGripUp)
  }

  // ★ 窄屏选中节点 ⇒ 自动展开写作区（* 原型：点头像节点弹面板）⚠
  useEffect(() => {
    if (isNarrow && selectedVid != null) setPanelCollapsed(false)
  }, [isNarrow, selectedVid])
  // ★ mainRef 仍由窄屏上下拖用；左右两栏 + 拖拽交给 components/SplitPane
  const mainRef = useRef<HTMLDivElement>(null)

  const [hint, setHint] = useState('')
  // ★ 画布当前阶段（* 布局动画中 / 布局完成 / 流星已启动）——* 用来验证效果真的跑了 ⚠
  const [phase, setPhase] = useState('')


  const p = project.data
  const g = graph.data
  // ★ 个人版：没有身份，能打开就能改图
  const canWrite = true

  // ★ 用**稳定引用**，⛔ 不用 `|| []`（* 见 EMPTY_ITEMS 的说明）⚠
  const pathItems = pathQ.data?.items ?? EMPTY_ITEMS
  const stale = pathQ.data?.stale ?? EMPTY_VIDS
  const pathVids = useMemo(() => pathItems.map((i) => i.vid), [pathItems])
  const hasPath = pathVids.length > 0
  const ordinalOf = useMemo(() => {
    const m = new Map<number, number>()
    pathItems.forEach((i) => m.set(i.vid, i.ordinal))
    return m
  }, [pathItems])

  // ★★ shownCount **只由下面的焦点 effect 一次设到位**（focusVids.length）⚠
  //   旧代码这里先用 initialBatch() 设 15，焦点 effect 再改成「焦点+邻居」（2/7），
  //   graph prop 变两次 ⇒ GraphCanvas 建两次 ⇒ sigma.kill() 清空容器 ⇒ 一闪而过。
  //   现在所有进入路径都有焦点（URL 或默认节点），不再需要 initialBatch 这条分支。

  /**
   * ★★ `D105`：展示顺序 = **学习路径优先，其余按度数补齐** ⚠
   *
   * ```
   * ★★ 路径里的节点排最前（* 作者指定的阅读顺序）✅
   * ★★ 路径排完（* 或作者没排）⇒* 剩下的按**度数从高到低**接在后面 ✅
   *   · · ★ 否则路径比首批短时，* 「加载更多 / 显示全部」永远不出现 ⇒
   *     * 用户只能盯着那几个节点（* 实测踩到）⚠
   * ```
   */
  const orderVids = useMemo(() => {
    if (!g) return []
    const deg = new Map<number, number>()
    for (const e of g.edges) {
      deg.set(e.from, (deg.get(e.from) || 0) + 1)
      deg.set(e.to, (deg.get(e.to) || 0) + 1)
    }
    const inGraph = new Set(g.nodes.map((n) => n.vid))

    // ★★ 焦点：`?node=` 指定时，它和**直接相连的节点**排最前
    //   （所有者：「点击列表，就跳转到展示相应节点，以及其直接连接节点的图谱」）
    const focus: number[] = []
    if (deepVid != null && inGraph.has(deepVid)) {
      focus.push(deepVid)
      for (const e of g.edges) {
        if (e.from === deepVid && inGraph.has(e.to)) focus.push(e.to)
        else if (e.to === deepVid && inGraph.has(e.from)) focus.push(e.from)
      }
    }

    const head = [
      ...(hasPath ? pathVids.filter((v) => inGraph.has(v)) : []),
      ...focus,
    ]
    const headSet = new Set(head)
    const tail = [...g.nodes]
      .filter((n) => !headSet.has(n.vid))
      .sort((a, b) => (deg.get(b.vid) || 0) - (deg.get(a.vid) || 0) || a.vid - b.vid)
      .map((n) => n.vid)
    return [...head, ...tail]
  }, [g, hasPath, pathVids, deepVid])

  const shownVids = useMemo(
    () => new Set(orderVids.slice(0, shownCount ?? initialBatch())),
    [orderVids, shownCount],
  )

  /** ★★ 焦点视图：`?node=` 给的节点 + **直接邻居**（⛔ 不多拉无关节点）⚠
   *  · · 否则补满 16 个时，一屏全是它 import 的头文件，反而看不清主干 */
  const focusVids = useMemo(() => {
    if (!g || deepVid == null) return [] as number[]
    const inGraph = new Set(g.nodes.map((n) => n.vid))
    if (!inGraph.has(deepVid)) return []
    const out = [deepVid]
    for (const e of g.edges) {
      if (e.from === deepVid && inGraph.has(e.to)) out.push(e.to)
      else if (e.to === deepVid && inGraph.has(e.from)) out.push(e.from)
    }
    return [...new Set(out)]
  }, [g, deepVid])

  // ★ 焦点：只展示「它 + 直接邻居」（正好这么多，不多也不少）
  //   URL 没带 ?node= 时，用默认第一个节点当焦点（一次确定，不重建）
  useEffect(() => {
    if (!g || orderVids.length === 0) return

    // ① 没有 URL 参数 ⇒ 设默认焦点（只设一次）
    if (urlVid == null && defaultFocusVid == null) {
      setDefaultFocusVid(orderVids[0])
      return   // 等下一轮 deepVid 生效再设 shownCount
    }
    if (deepVid == null) return

    // ② 焦点已定 ⇒ 一次设好 shownCount（它 + 邻居），⛔ 不再走 initialBatch
    if (focusVids.length) setShownCount(focusVids.length)
    setSelectedVid(deepVid)
  }, [urlVid, defaultFocusVid, deepVid, g, orderVids, focusVids.length])


  /** ★★ `D105`：交给画布的**子集**（* 边只留两端都在集合里的）⚠ */
  const view = useMemo(() => {
    if (!g) return null
    const rank = new Map(orderVids.map((v, i) => [v, i]))
    const nodes = g.nodes
      .filter((n) => shownVids.has(n.vid))
      .sort((a, b) => (rank.get(a.vid) ?? 0) - (rank.get(b.vid) ?? 0))
    const edges = g.edges
      .filter((e) => shownVids.has(e.from) && shownVids.has(e.to))
    return { ...g, nodes, edges }
  }, [g, shownVids, orderVids])

  // ★★★ 2026-11-05：**默认选中第一个节点**（所有者要求图谱页与列表页一致）
  //   排序口径与"首批展示"相同（路径优先 → 度数高优先）⇒ 选中的就是左栏第一个
  //   ⚠ 只做一次：用户点过 / 深链带了 ?node=，之后不再干预
  const autoPickedRef = useRef(false)
  useEffect(() => {
    if (autoPickedRef.current) return
    if (selectedVid != null) {
      autoPickedRef.current = true
      return
    }
    if (!g || orderVids.length === 0) return
    autoPickedRef.current = true
    setSelectedVid(orderVids[0])
  }, [g, orderVids, selectedVid])

  const selected = useMemo<GraphNode | null>(() => {
    if (!g || selectedVid == null) return null
    return g.nodes.find((n) => n.vid === selectedVid) || null
  }, [g, selectedVid])
  const codeData = useCodeData(projectRef, selected)

  /**
   * ★★ 一直要有一个选中节点（所有者：「点击画布没点击节点，就显示未选中节点，这不行」）
   *   没选中 / 选中的节点被隐藏了 ⇒ 自动挑第一个。
   */
  useEffect(() => {
    if (selectedVid != null) return
    const first = g?.nodes?.[0]
    if (first) setSelectedVid(first.vid)
  }, [g, selectedVid])

  // ★ 把文件树/源码数据挂到 ribbonBus ⇒ 全局「目录」面板与右栏共享同一份
  useEffect(() => {
    patchRibbon({ codeData })
    return () => clearRibbon(['codeData'])
  }, [codeData])

  /**
   * ★★★ **右栏 = 一个 tab 数组**（源码 / 仿写 / 笔记混在一起）。
   *
   * 所有者（2026-12-02）：「仿写 tab 与笔记 tab 功能上没区别，为什么又整出两份代码？」
   * ⇒ 三种内容只在**字段**上不同，操作是同一套：
   *   打开 = 往数组里加一项，关闭 = 从数组里删一项，脏标记 = 各自字段算。
   */
  type PaneTab =
    | { kind: 'source'; id: 'source' }
    | {
        kind: 'imitation'
        id: string
        /** 12 位十六进制，对外唯一标识 */
        ref: string
        /** 人读编号，只给界面显示 */
        no: number
        node_vid: number
        name: string
        lang: string
        nodeName: string
        /** 编辑器挂载初值（打字时不改它） */
        text: string
        /** 已落盘内容（判断是否需要写） */
        savedText: string
        /** 有未保存修改（由编辑器 onChange 上报） */
        dirty: boolean
        /** 显式重载版本；变化才允许 CodeViewer 重建 */
        docVersion: number
      }
    | {
        kind: 'note'
        id: string
        ref: string
        nodeId: number
        title: string
        /** 有未保存修改（NoteEditPage 上报） */
        dirty: boolean
      }

  type ImitTab = Extract<PaneTab, { kind: 'imitation' }>
  type NoteTab = Extract<PaneTab, { kind: 'note' }>

  const [paneTabs, setPaneTabs] = useState<PaneTab[]>([{ kind: 'source', id: 'source' }])
  const [activeTab, setActiveTab] = useState<string>('source')

  /** ★ 同步镜像：ribbon 回调 / 关闭动作里要**立刻**读到最新值（state 还没提交） */
  const paneTabsRef = useRef<PaneTab[]>(paneTabs)
  paneTabsRef.current = paneTabs

  /** ★ 仿写编辑器文档镜像：编辑器文档是真相，这里只给保存/关闭前落盘读取。 */
  const imitTextRef = useRef<Record<string, string>>({})

  /** ★ 当前激活笔记的「关闭前落盘」函数（由 NoteEditPage 注册） */
  const noteFlushRef = useRef<(() => Promise<void>) | null>(null)

  // ── 派生（渲染用，⛔ 不是第二份真相）──
  const imits = useMemo(
    () => paneTabs.filter((t): t is ImitTab => t.kind === 'imitation'),
    [paneTabs],
  )
  const noteTabs = useMemo(
    () => paneTabs.filter((t): t is NoteTab => t.kind === 'note'),
    [paneTabs],
  )
  const sourceOpen = paneTabs.some((t) => t.kind === 'source')

  /** 只改仿写那一条 */
  const patchImit = useCallback((id: string, patch: Partial<ImitTab>) => {
    setPaneTabs((prev) =>
      prev.map((t) =>
        t.kind === 'imitation' && t.id === id ? { ...t, ...patch } : t,
      ),
    )
  }, [])

  // ★ 侧栏「仿写」点一个文件（或新建后）⇒ 右栏打开它
  useEffect(() => {
    patchRibbon({
      openImitation: (meta) => {
        const exist = paneTabsRef.current.find(
          (x) => x.kind === 'imitation' && x.ref === meta.ref,
        )
        if (exist) {
          setActiveTab(exist.id)
          return
        }
        const n = g?.nodes?.find((x) => x.vid === meta.node_vid)
        const id = `imit-${meta.ref}`
        setPaneTabs((prev) => [
          ...prev,
          {
            kind: 'imitation',
            id,
            ref: meta.ref,
            no: meta.no,
            node_vid: meta.node_vid,
            name: meta.name,
            text: '', // 先空，读到内容后再灌并 bump docVersion
            savedText: '',
            dirty: false,
            docVersion: 0,
            lang: meta.lang || langFromPath(meta.name) || 'text',
            nodeName: n?.name || String(meta.node_vid),
          },
        ])
        imitTextRef.current[id] = ''
        setActiveTab(id)
        // ★ 从磁盘读内容（文件是真相）；docVersion++ 触发一次显式重载
        void (async () => {
          try {
            const r = await personalApi.readImitation(projectRef, meta.node_vid, meta.ref)
            const text = r.text || ''
            imitTextRef.current[id] = text
            setPaneTabs((prev) => prev.map((t) =>
              t.kind === 'imitation' && t.id === id
                ? { ...t, text, savedText: text, dirty: false, docVersion: t.docVersion + 1 }
                : t,
            ))
          } catch {
            imitTextRef.current[id] = ''
            setPaneTabs((prev) => prev.map((t) =>
              t.kind === 'imitation' && t.id === id
                ? { ...t, text: '', savedText: '', dirty: false, docVersion: t.docVersion + 1 }
                : t,
            ))
          }
        })()
      },
    })
    return () => clearRibbon(['openImitation'])
  }, [g, projectRef, patchImit])

  // ★ 侧栏重命名 / 删除仿写 ⇒ 右栏 tab 跟着变（否则 tab 上还挂着旧名字）
  useEffect(() => {
    patchRibbon({
      imitationRenamed: (ref: string, name: string, lang: string) => {
        setPaneTabs((prev) =>
          prev.map((t) =>
            t.kind === 'imitation' && t.ref === ref ? { ...t, name, lang } : t,
          ),
        )
      },
      imitationDeleted: (ref: string) => {
        // ★ 侧栏删的文件不需要再落盘 ⇒ 只摘掉 tab（⛔ 不走 closeTab 的 flush）
        const id = `imit-${ref}`
        delete imitTextRef.current[id]
        const rest = paneTabsRef.current.filter((x) => x.id !== id)
        setPaneTabs(rest)
        setActiveTab((cur) =>
          cur === id ? rest.find((x) => x.kind === 'source')?.id || rest[0]?.id || '' : cur,
        )
      },
    })
    return () => clearRibbon(['imitationRenamed', 'imitationDeleted'])
  }, [])

  // ★ 侧栏点笔记 / 新建笔记 ⇒ 右栏 tab 打开（嵌入 NoteEditPage）
  useEffect(() => {
    patchRibbon({
      openNote: (spec) => {
        if (!spec.ref) return
        const id = `note-${spec.ref}`
        setPaneTabs((prev) =>
          prev.some((x) => x.id === id)
            ? prev
            : [
                ...prev,
                {
                  kind: 'note',
                  id,
                  ref: spec.ref!,
                  nodeId: spec.nodeId,
                  title: spec.title || spec.ref!,
                  dirty: false,
                },
              ],
        )
        setActiveTab(id)
      },
    })
    return () => clearRibbon(['openNote'])
  }, [])

  /** 保存失败的原因（空 = 正常） */
  const [saveErr, setSaveErr] = useState('')

  /**
   * ★★ 仿写的保存动作（调度交给 useAutoSave，和笔记共用同一套）。
   *   只写「当前激活那个」—— 右栏同时只挂一个编辑器。
   */
  const saveImitById = useCallback(async (id: string) => {
    const cur = paneTabsRef.current.find(
      (x): x is ImitTab => x.kind === 'imitation' && x.id === id,
    )
    if (!cur) return
    // ★ VSCode 口径：编辑器文档是真相；React state 的 text 只是挂载初值。
    const text = imitTextRef.current[cur.id] ?? cur.text
    if (text === cur.savedText) return
    try {
      await personalApi.saveImitation(projectRef, cur.node_vid, cur.ref, text)
      // ★ 只更新落盘基线；保存期间用户继续打字 ⇒ 仍保持 dirty。
      const latest = imitTextRef.current[cur.id] ?? text
      const stillDirty = latest !== text
      patchImit(cur.id, { savedText: text, dirty: stillDirty })
      if (stillDirty) scheduleImitSaveRef.current()
      setSaveErr('')
    } catch (e) {
      setSaveErr(`保存失败：${String((e as Error)?.message || e)}`)
      patchImit(cur.id, { dirty: true })
    }
  }, [projectRef, patchImit])

  const doSaveImit = useCallback(async () => {
    await saveImitById(activeTab)
  }, [activeTab, saveImitById])

  const scheduleImitSaveRef = useRef<() => void>(() => undefined)
  const { schedule: scheduleImitSave, flush: flushImitSave } = useAutoSave(doSaveImit)
  scheduleImitSaveRef.current = scheduleImitSave

  // ★ Ctrl+S 立即保存（习惯性按 Ctrl+S 的人不该被晾着）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return
      if (activeTab === 'source') return
      e.preventDefault()
      void flushImitSave().catch(() => undefined)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeTab, flushImitSave])

  // ★ 切 tab 前把没写的存掉（否则切走再切回来才能看到内容，容易丢）
  const lastTabRef = useRef<string>(activeTab)
  useEffect(() => {
    const prev = lastTabRef.current
    if (prev !== activeTab && prev !== 'source') {
      void saveImitById(prev).catch(() => undefined)
    }
    lastTabRef.current = activeTab
  }, [activeTab, saveImitById])

  /** 当前激活的仿写 / 笔记（给右栏渲染用） */
  const activeImit = useMemo(() => {
    const t = paneTabs.find((x) => x.id === activeTab)
    return t?.kind === 'imitation' ? t : null
  }, [paneTabs, activeTab])
  const activeNote = useMemo(() => {
    const t = paneTabs.find((x) => x.id === activeTab)
    return t?.kind === 'note' ? t : null
  }, [paneTabs, activeTab])

  /** 源码 tab 的名字：当前节点所在文件名 */
  const sourceTabName = selected?.rel_path
    ? selected.rel_path.split('/').pop() || '源码'
    : '源码'

  /**
   * ★★ **关闭一个 tab —— 全项目只有这一份实现**。
   *
   * 顺序：先让内容落盘（只对激活那个，因为右栏同时只挂一个编辑器）
   *       → 从数组摘掉 → 若关的是当前 tab，回落到还剩的（优先源码）。
   *
   * ⚠ 落盘一律**丢后台**（不 await）—— 否则点 × 会卡一两秒。
   */
  const closeTab = useCallback(
    (id: string) => {
      const t = paneTabsRef.current.find((x) => x.id === id)
      if (id === activeTab) {
        if (t?.kind === 'imitation') {
          void saveImitById(id).catch(() => undefined)
        } else if (t?.kind === 'note' && noteFlushRef.current) {
          void Promise.resolve(noteFlushRef.current()).catch(() => undefined)
        }
      }
      const rest = paneTabsRef.current.filter((x) => x.id !== id)
      setPaneTabs(rest)
      setActiveTab((cur) =>
        cur === id ? rest.find((x) => x.kind === 'source')?.id || rest[0]?.id || '' : cur,
      )
    },
    [activeTab, saveImitById],
  )

  /** tab 栏数据：名字 / 脏标记 / 关闭动作，一套算完 */
  const tabs = useMemo(
    () =>
      paneTabs.map((t) => ({
        id: t.id,
        name:
          t.kind === 'source' ? sourceTabName : t.kind === 'imitation' ? t.name : t.title,
        closeable: true,
        dirty:
          t.kind === 'imitation'
            ? t.dirty
            : t.kind === 'note'
              ? t.dirty
              : false,
        onClose: () => closeTab(t.id),
      })),
    [paneTabs, sourceTabName, closeTab],
  )


  // ★ 侧栏「节点」分组点一行 ⇒ 选中 + 聚焦（与画布点击等价）
  useEffect(() => {
    patchRibbon({
      selectNode: (vid: number) => {
        setSelectedVid(vid)
        setFocusVid(vid)
      },
    })
    return () => clearRibbon(['selectNode'])
  }, [])

  // ★ 把当前选中节点同步给 ribbonBus（侧栏节点列表高亮 / 思考面板新建白板用）
  useEffect(() => {
    patchRibbon({ currentNodeVid: selectedVid ?? undefined })
    // ★ 选了别的节点 ⇒ 源码 tab 重新打开并聚焦（关掉后点节点还能看到代码）
    if (selectedVid != null) {
      setPaneTabs((prev) =>
        prev.some((t) => t.kind === 'source')
          ? prev
          : [{ kind: 'source', id: 'source' } as PaneTab, ...prev],
      )
      setActiveTab('source')
    }
  }, [selectedVid])

  // ★★ 执行流：点某条链 → 高亮链上节点（传空数组清除）
  const [flowVids, setFlowVids] = useState<number[]>([])
  // ★ 当前高亮的是「哪一条」—— 社区与执行流共用一个，避免两边都显示选中但只亮一种
  const [highlightKey, setHighlightKey] = useState<string | null>(null)
  const pickHighlight = (vids: number[], key: string | null) => {
    setFlowVids(vids)
    setHighlightKey(key)
  }
  const nameMap = useMemo(() => {
    const m = new Map<number, string>()
    for (const n of g?.nodes || []) m.set(n.vid, n.name)
    return m
  }, [g])

  /** ★ kind 统计（* 图例按**全图**数据来，* ⛔ 不用子集误导）⚠ */
  const kinds = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of g?.nodes || []) m.set(n.kind, (m.get(n.kind) || 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [g])


  /** ★ 显示全部 / 收起（同一个按钮来回切，收起时回到点之前的节点数） */
  const toggleShowAll = () => {
    if (!showAllNodes) {
      beforeShowAllRef.current = shownCount ?? initialBatch()
      setShownCount(orderVids.length)
      setShowAllNodes(true)
    } else {
      setShownCount(beforeShowAllRef.current ?? initialBatch())
      setShowAllNodes(false)
    }
  }

  const search = () => {
    const kw = q.trim().toLowerCase()
    if (!kw || !g) return
    const hit =
      g.nodes.find((n) => (n.name || '').toLowerCase() === kw) ||
      g.nodes.find((n) => (n.name || '').toLowerCase().includes(kw)) ||
      g.nodes.find((n) => (n.qname || '').toLowerCase().includes(kw))
    if (!hit) {
      setHint(`没有找到「${q.trim()}」`)
      return
    }
    // ★★ `D107`：* 目标不在当前视图 ⇒* 先加进来，* ⛔ 不静默失败 ✅
    if (!shownVids.has(hit.vid)) {
      const rank = orderVids.indexOf(hit.vid)
      setShownCount(rank >= 0 ? Math.max(shownCount ?? 0, rank + 1) : (g?.nodes.length ?? 0))
    }
    setFocusVid(hit.vid)
    setSelectedVid(hit.vid)
    setHint('')
  }

  const addToPath = async (node: GraphNode) => {
    setHint('')
    try {
      await append.mutateAsync(node.vid)
      setHint(`已把「${node.name}」加入学习路径（第 ${pathItems.length + 1} 个）`)
    } catch (e) {
      setHint(errorMessage(e))
    }
  }

  const removeNode = async (node: GraphNode) => {
    setHint('')
    try {
      await removeFromPath.mutateAsync(node.vid)
      setHint(`已把「${node.name}」从学习路径移除`)
    } catch (e) {
      setHint(errorMessage(e))
    }
  }

  const move = async (index: number, dir: -1 | 1) => {
    const next = [...pathVids]
    const to = index + dir
    if (to < 0 || to >= next.length) return
    ;[next[index], next[to]] = [next[to], next[index]]
    try {
      await replace.mutateAsync(next)
    } catch (e) {
      setHint(errorMessage(e))
    }
  }

  const cleanStale = async () => {
    setHint('')
    try {
      await replace.mutateAsync(pathVids)
      setHint(`已清理 ${stale.length} 个失效节点`)
    } catch (e) {
      setHint(errorMessage(e))
    }
  }

  if (graph.isError || pathQ.isError) {
    return (
      <AppLayout page={false}>
        <div className="card" style={{ padding: 28, textAlign: 'center' }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>不存在或无权访问</div>
          <div className="faint" style={{ fontSize: 12.5, marginTop: 6 }}>
            {errorMessage(graph.error || pathQ.error)}
          </div>
          <div className="mt-4">
            <Link to="/workspace">
              <Button>回工作区</Button>
            </Link>
          </div>
        </div>
      </AppLayout>
    )
  }

  // ★★ 焦点没定之前不渲染画布：⛔ 否则先用 initialBatch() 渲染15个，
  //   默认焦点 effect 再设成「它+邻居」⇒ graph prop 变两次 ⇒ 建图两次 ⇒ 一闪而过。
  //   ⇒ 等 deepVid 确定（URL 带来 或 默认节点设好）再挂载 GraphCanvas，一次到位 ⚠
  const loading = graph.isLoading || pathQ.isLoading || !view || deepVid == null || shownCount == null

  return (
    <AppLayout
      page={false}
    >
      {/* ★★★ 工具条挂在**顶栏那一行**（画布上不再有浮层）⚠ */}
      {/* ★★★ 2026-11-05：顶栏工具条改用公共组件 PageBar（所有页面统一）⚠ */}
      <PageBar>
        <RailButton
          icon={<List size={13} />}
          label="列表"
          title="回到节点列表（可以从头找）"
          onClick={() => navigate(`/p/${encodeURIComponent(projectRef)}`)}
        />
        <RailButton
          icon={<GitBranch size={13} />}
          label="改图"
          title="改图：解析不准的地方在这里补"
          onClick={() => setCurateOpen(true)}
        />
        {/* ★★ 2026-11-08：原「工具」下拉拆成独立图标，全部直接排在左栏
            所有者：「工具点了，不要出现一个弹窗，把里面的按钮都拆到左栏」
            ⛔ 不再有 RailMenu 折叠项；开关态用 active（aria-pressed）显示 */}
        <RailButton
          icon={<Route size={13} />}
          label="学习路径"
          title={`学习路径（${pathItems.length}）`}
          active={pathOpen}
          onClick={() => setPathOpen((v) => !v)}
        />
          <RailButton
            icon={<Workflow size={13} />}
            label="AI 学习路径"
            active={learnPathOpen}
            onClick={() => setLearnPathOpen((v) => !v)}
          />
        <RailButton
          icon={panelFull ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          label={panelFull ? '退出全屏' : '写作全屏'}
          title={panelFull ? '退出写作区全屏' : '写作区占满主区域（隐藏图谱）'}
          active={panelFull}
          onClick={() => {
            setFullscreen(false)
            setWritingCollapsed(false)
            setPanelFull((v) => !v)
          }}
        />
        {(showAllNodes || (shownCount != null && shownCount < orderVids.length)) && (
          <RailButton
            icon={showAllNodes ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            label={showAllNodes ? '收起' : '显示全部'}
            title={showAllNodes ? '收起，回到刚才那批节点' : '把剩下的节点也画出来'}
            active={showAllNodes}
            onClick={toggleShowAll}
          />
        )}
      </PageBar>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 0,
          // ★ 与列表页完全一致：顶部 0、左右 18px ⇒ 顶栏下面直接是卡片，顶满
          // ★ 与列表页一致：贴边铺满，只有全屏模式保留 12px
          padding: fullscreen ? 12 : 0,
          // ★★ 移动端用 `dvh`（* 动态视口高，* 避开地址栏伸缩）⚠
          height: fullscreen ? '100dvh' : 'calc(100dvh - var(--nav-h, 40px))',
          minHeight: fullscreen ? undefined : 520,
          ...(fullscreen
            ? { position: 'fixed', inset: 0, zIndex: 60, background: 'var(--card)', padding: 12 }
            : {}),
        }}
      >
        {/* ★ 主区 **不留 gap**：* 间距全给分隔条，* 否则 12 + 6 会空出一条大缝 ⚠ */}
        <SplitPane
          containerRef={mainRef}
          fixed="right"
          initial={340}
          min={280}
          otherMin={320}
          collapsed={panelFull || writingCollapsed}
          collapsedSide={panelFull ? 'left' : 'right'}
          divider={!panelFull && !writingCollapsed}
          resizable={!panelFull && !writingCollapsed}
          snap
          onCollapsedChange={(next, side) => {
            if (side === 'left') {
              setPanelFull(next)
              if (!next) setWritingCollapsed(false)
              return
            }
            if (side === 'right') {
              setWritingCollapsed(next)
              if (!next) setPanelFull(false)
            }
          }}
          style={{ flex: 1, minHeight: 0, minWidth: 0 }}
        >
        {/* 写作区全屏时画布隐藏（* 两者互斥）⚠ */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            // ★★★ 必须 `minHeight:0` ——* flex 列里默认 `min-height:auto`，
            //   * 图区会被 canvas 撑住、* 挤不下去（* 写作区上提时图不缩）⚠
            minHeight: 0,
            display: panelFull ? 'none' : 'flex',
            flexDirection: 'column',
            position: 'relative',
          }}
        >
          {/* ★★★ 左上角两颗胶囊（* 形似 code_network：悬浮、圆角、点开才展开，
              压在图谱上、不占高度）⚠ */}

          <div
            className="card"
            style={{
              flex: 1,
              minHeight: 0,
              overflow: 'hidden',
              padding: 0,
              position: 'relative',
              display: 'flex',
              flexDirection: 'column',
              // ★ 这张卡在 SplitPane 顶层子元素**内部**，decorate 覆盖不到它；
              //   圆角/边框/阴影在这里一并去掉（所有者截图圈出的右上角圆角）
              border: 'none',
              borderRadius: 0,
              boxShadow: 'none',
            }}
          >
            {/* ★★★ 2026-11-06：提示/路径面板移到**卡片内部** ⚠
                原来它们在卡片之前占高度，把左栏卡片往下推 ⇒ 右栏没这行 ⇒ 两栏顶部错开，
                且绝对定位的全屏按钮正好被左栏卡片的上边框横穿（所有者截图反馈）。
                现在两栏卡片都从各自容器顶部开始，始终对齐、顶格。 */}
            <div style={{ flexShrink: 0, padding: '8px 12px 0 12px' }}>
              {/* ★★ `D107`：失效 vid 提示 + 一键清理（* ⛔ 不自动删）⚠ */}
              {stale.length > 0 && (
                <div
                  className="card flex items-center gap-2 flex-wrap"
                  style={{ padding: '8px 12px', marginBottom: 8, borderColor: 'var(--warn)' }}
                >
                  <span style={{ fontSize: 12.5 }}>
                    学习路径里有 <b>{stale.length}</b> 个节点已不在图中（代码可能变了）：
                    <code style={{ marginLeft: 6, fontSize: 11 }}>{stale.slice(0, 5).join('、')}</code>
                    {stale.length > 5 ? ' …' : ''}
                  </span>
                  <Button
                    icon={<Trash2 size={12} />}
                    style={{ marginLeft: 'auto' }}
                    disabled={!canWrite || replace.isPending}
                    onClick={cleanStale}
                  >
                    一键清理
                  </Button>
                </div>
              )}

              {/* ★★ 没有路径时的提示（* 作者自己排；* 读者看到度数兜底）⚠ */}
              {!loading && !hasPath && (
                <div className="faint" style={{ fontSize: 11.5, marginBottom: 6 }}>
                  作者还没有排学习路径 —— 现在按「连接数」展示前 {view?.nodes.length ?? 0} 个。
                  {canWrite && '在节点面板点「加入路径」即可开始编排。'}
                </div>
              )}

              {hint && (
                <div className="faint" style={{ fontSize: 11.5, marginBottom: 6 }}>
                  {hint}
                </div>
              )}

              {/* ★★ `D106`：路径面板（* 作者可排序，* 其他人只读）⚠ */}
              {pathOpen && (
                <div className="card" style={{ padding: 10, marginBottom: 8, maxHeight: 200, overflow: 'auto' }}>
                  {pathItems.length === 0 ? (
                    <div className="faint" style={{ fontSize: 12 }}>
                      还没有排学习路径 —— 在节点面板点「加入路径」开始。
                    </div>
                  ) : (
                    pathItems.map((item, i) => (
                      <div
                        key={item.vid}
                        className="flex items-center gap-2"
                        style={{ padding: '3px 0', fontSize: 12 }}
                      >
                        <span className="faint" style={{ width: 22, textAlign: 'right' }}>
                          {i + 1}
                        </span>
                        <button
                          type="button"
                          style={{ cursor: 'pointer', background: 'none', border: 'none', color: 'var(--accent)' }}
                          onClick={() => {
                            setSelectedVid(item.vid)
                            setFocusVid(item.vid)
                          }}
                        >
                          {item.name}
                        </button>
                        <span className="faint" style={{ fontSize: 10.5 }}>
                          {item.rel_path}:{item.line}
                        </span>
                        {canWrite && (
                          <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              title="上移"
                              disabled={i === 0 || replace.isPending}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-sub)' }}
                              onClick={() => move(i, -1)}
                            >
                              <ChevronUp size={13} />
                            </button>
                            <button
                              type="button"
                              title="下移"
                              disabled={i === pathItems.length - 1 || replace.isPending}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-sub)' }}
                              onClick={() => move(i, 1)}
                            >
                              <ChevronDown size={13} />
                            </button>
                            <button
                              type="button"
                              title="移除"
                              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--err)' }}
                              onClick={() => removeNode({ vid: item.vid, name: item.name } as GraphNode)}
                            >
                              <X size={13} />
                            </button>
                          </span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
                {/* AI 学习路径面板 */}
                {learnPathOpen && (
                  <div className="card" style={{ padding: 10, marginBottom: 8 }}>
                    <LearningPathPanel
                      projectRef={projectRef}
                      selectedVid={selectedVid}
                      onPick={(vid) => { setSelectedVid(vid); setFocusVid(vid) }}
                    />
                  </div>
                )}
            </div>
            <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
              {loading ? (
                <div className="flex items-center justify-center h-full gap-2">
                  <Loader2 size={16} className="animate-spin" style={{ color: 'var(--text-sub)' }} />
                  <span className="faint" style={{ fontSize: 12.5 }}>
                    正在拉取整张图（节点 / 边 / 补丁）…
                  </span>
                </div>
              ) : view && view.nodes.length === 0 ? (
                <div className="flex items-center justify-center h-full">
                  <EmptyState
                    title="这个项目还没有图"
                    hint="先去工作区触发拉取代码并解析"
                    icon={<Workflow size={28} />}
                    action={
                      <Link to="/workspace">
                        <Button variant="primary">去工作区</Button>
                      </Link>
                    }
                  />
                </div>
              ) : (
                <>
                {/* ★ 统计已移到页脚托底条（* 避免和图例叠在左下角）⚠ */}
                              <GraphCanvas
                  graph={view}
                  meteors={meteors}
                  meteorSpeed={meteorSpeed}
                  meteorSizeRatio={meteorSizeRatio}
                  nodeSizePx={nodeSizePx}
                  onPhase={setPhase}
                  fullGraph={g}
                  selectedVid={selectedVid}
                  highlightVids={flowVids}
                  onSelect={setSelectedVid}
                  // ★ 全屏代码区已废弃 ⇒ 选中节点并把右栏切到「代码」
                  onOpenCode={(vid) => setSelectedVid(vid)}
                  onAddToPath={(vid) => {
                    const node = view?.nodes.find((n) => n.vid === vid)
                    if (node) void addToPath(node)
                  }}
                  focusVid={focusVid}
                />
                </>
              )}
            </div>
          </div>

        </div>

        {!fullscreen && (
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            position: 'relative',
            // ★★★ 窄屏 ⇒ **两个平行盒子**（* 所有者：「写作区与图谱区是两个平行的
            //   盒子。提上去使用下面写作区的盒子把上面图谱区的盒子的高度挤掉，
            //   就像覆盖一样了」）⚠
            //   · · ★ 写作区 `height` 变大 ⇒ 图区（flex:1）**自动被挤矮** ✅
            //   · · ★ `marginTop:-12` + 上圆角 + 阴影 = 视觉上"浮在图上" ✅
            // ★★★ 桌面端：* 写作区**本身就是一整块白色面板**（* 即使没选节点）——
            //   · · 所有者：「右边写作区没有白色内容，能看见背景，但是呢，却有全屏
            //     按钮？全屏按钮不应该和白色面版区一起的吗？本来就是全屏白色面版区」
            //   · · ⇒ 背景/圆角/边框**由容器统一给**，* NodePanel 不再自己画卡片 ⚠
            ...(isNarrow
              ? {
                  // ★ 收起时只留抓手高度（* 否则抓手被裁掉、再也拉不开）⚠
                  height: panelFull ? undefined : panelCollapsed ? 22 : `${panelPct}%`,
                  marginTop: panelCollapsed || panelPct >= 99 ? 0 : -12,
                  zIndex: 5,
                  background: 'var(--card)',
                  // ★★ 所有者：「写作区与图谱区，就用一条横线分割就行，不要整些阴影效果」
                  //   ⇒ * 无圆角、* 无阴影，* 只留 1px 上边框 ⚠
                  borderTop: panelCollapsed ? 'none' : '1px solid var(--card-border)',
                  borderRadius: 0,
                  boxShadow: 'none',
                  overflow: 'hidden',
                  transition: panelDragging
                    ? 'none'
                    : 'height .32s cubic-bezier(.25,.8,.35,1), margin-top .32s ease',
                }
              : {
                  background: 'var(--card)',
                  // ★ 工作台面板不是卡片：⛔ 无圆角、无阴影，只留结构分界线。
                  borderRadius: 0,
                  border: '1px solid var(--card-border)',
                  boxShadow: 'none',
                  overflow: 'hidden',
                }),
          }}
        >
          {isNarrow && !panelFull && (
            <>
              {/* ★★ 抓手条：* 按住上下拖 = 调高度；* 点一下 = 收起/展开 ⚠ */}
              <div
                onPointerDown={onGripDown}
                onClick={() => {
                  // ★ 拖拽结束的那次 click 不算（* 否则一拖就收起）⚠
                  if (didDragRef.current) {
                    didDragRef.current = false
                    return
                  }
                  setPanelCollapsed((v) => !v)
                }}
                style={{
                  height: 22,
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'grab',
                  touchAction: 'none',
                  // ★ 手指友好：* 上下各留 4px 命中区
                  padding: '4px 0',
                  // ★ 原型 .panel-grip：* 4px 圆角横条
                }}
              >
                <div
                  style={{
                    width: 36,
                    height: 4,
                    borderRadius: 2,
                    background: 'var(--card-border)',
                  }}
                />
              </div>
            </>
          )}
          {/* ★★ 右栏：上下分栏（上=代码/学习路径，下=知识点/社区/执行流/问答） */}
            {/* ★★ 右栏：有笔记/白板时为正文，否则是代码 + 节点信息上下分栏 */}
            {noteView || boardView ? (
              <DetailPane
                projectRef={projectRef}
                node={selected}
                canWrite={canWrite}
                noteView={
                  noteView ? { ...noteView, nodeId: noteNodeId, parent: noteParent } : undefined
                }
                boardView={boardView ?? undefined}
              />
            ) : (
              <RightSidebar
                projectRef={projectRef}
                node={selected}
                source={codeData.source}
                sourceError={codeData.sourceError}
                loading={codeData.loading}
                focusLine={codeData.focusLine}
                onPickHighlight={pickHighlight}
                activeKey={highlightKey}
                nameOf={(v) => nameMap.get(v) || String(v)}
                onPickNode={(v) => { setSelectedVid(v); setFocusVid(v) }}
                imitation={activeImit}
                onImitationChange={(text) => {
                    // ★ 编辑器文档是真相：只更新 ref + 脏标记，不回写 tab.text。
                    imitTextRef.current[activeTab] = text
                    const cur = paneTabsRef.current.find((x) => x.id === activeTab)
                    if (cur?.kind === 'imitation') {
                      patchImit(activeTab, { dirty: text !== cur.savedText })
                    }
                    scheduleImitSave()
                  }}
                tabs={tabs}
                activeTab={activeTab}
                onSelectTab={setActiveTab}
                onCloseTab={(id) => {
                  // ★ 一份实现：找到那个 tab，让它自己关自己
                  tabs.find((t) => t.id === id)?.onClose()
                }}
                saveError={saveErr}
                activeNote={activeNote}
                registerNoteFlush={(fn) => {
                  noteFlushRef.current = fn
                }}
                onNoteState={(id, st) =>
                  setPaneTabs((prev) =>
                    prev.map((t) =>
                      t.kind === 'note' && t.id === id
                        ? { ...t, dirty: st.dirty, title: st.title || t.title }
                        : t,
                    ),
                  )
                }
              />
            )}
        </div>
        )}
        </SplitPane>

        {/* ★★★ **托底状态条**（* 所有者：「我页面底下也有一块的，你写的界面没了，
            整个画布都是悬空的」）——* 一条固定高度，占住底部，画布不再悬空 ⚠ */}
        <div
          style={{
            // ★★ 用 `flex: 0 0 26px` 而不是 height ——* flex 容器里 height 会被拉伸 ⚠
            flex: '0 0 26px',
            marginTop: 6,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 11,
            color: 'var(--text-sub)',
            borderTop: '1px solid var(--card-border)',
            paddingLeft: 4,
            flexShrink: 0,
            // ★ 锁死高度：* 文字不换行、不撑高（* 否则托底条被内容顶成两行）⚠
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            maxHeight: 26,
          }}
        >
          {g && (
            <span>
              已展示 {view?.nodes.length ?? 0} / {g.nodes.length} 节点
            </span>
          )}
          {phase && <span style={{ color: 'var(--accent)' }}>{phase}</span>}
          <span style={{ marginLeft: 'auto', opacity: 0.55 }}>
            {g ? `${g.edges.length} 边` : ''}
            {g && (g.manualNodeCount + g.manualEdgeCount > 0
              ? ` · 人工补 ${g.manualNodeCount + g.manualEdgeCount} 项`
              : '')}
            {' · 构建 '}
            {(typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : '').slice(5, 16).replace('T', ' ')}
          </span>
        </div>
      </div>

      {/* ★★ 改图抽屉（解析不准的地方在这里补）⚠ */}
      <CuratePanel
        open={curateOpen}
        projectRef={projectRef}
        nodes={graph.data?.nodes ?? []}
        onClose={() => setCurateOpen(false)}
        onChanged={() => void graph.refetch()}
        canReparse={!(project.data as unknown as { is_blank?: boolean })?.is_blank}
        blank={!!(project.data as unknown as { is_blank?: boolean })?.is_blank}
      />
    </AppLayout>
  )
}
