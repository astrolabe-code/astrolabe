import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { BookOpenText, ChevronDown, ChevronRight, ListTree, LockOpen, Pencil, Trash2, X } from 'lucide-react'
import type { NoteKind } from '../../api/types'
import { errorMessage } from '../../api/errors'
import { cardId, type CardInfo } from '../../api/code'
import { personalApi } from '../../api/personal'
import AppLayout from '../../components/AppLayout'
import SplitPane from '../../components/SplitPane'
import { PageBar, RailButton } from '../../components/PageBar'
import Button from '../../components/ui/Button'
import Modal from '../../components/ui/Modal'
import AnchorPicker from './AnchorPicker'
import MilkdownEditor, { type MilkdownEditorApi } from './MilkdownEditor'
import { useAutoSave } from '../../lib/useAutoSave'
import MilkdownLazy from './MilkdownLazy'
import { closeTab, replaceTab, setTabTitle } from '../../lib/tabBus'
  import { patchRibbon, clearRibbon, ribbonActions } from '../../lib/ribbonBus'
  import { publishCaretStatus, clearCaretStatus } from '../../lib/statusBus'

import { NOTE_KINDS, KIND_META, kindMeta } from '../../lib/kindMeta'
  import { kindColor as nodeKindColor, kindKnown } from '../../lib/kindLabel'
  import { useGraphNodes } from '../../query/graph'
import { autoTitle } from './autoTitle'
import { markResume } from '../../lib/resume'
import { extractToc, scrollToHeading, type TocItem } from '../../lib/toc'
import { useCollapsed } from '../../lib/useCollapsed'
import { useCreateNote, useDeleteNote, useNote, useUpdateNote } from '../../query/notes'

/** ★ embedded 时用「铺满容器的滚动壳」代替整页 .page 外壳，业务 JSX 原样包裹 */
function NoteShell({
  children,
  embedded,
  title,
}: {
  children: ReactNode
  embedded?: NoteEditEmbeddedProps
  title?: string
}) {
  if (!embedded) return <AppLayout title={title}>{children}</AppLayout>
  return (
    <div
      className="note-pane-body"
      style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 16px' }}
    >
      {children}
    </div>
  )
}

interface TocTreeNode {
  key: string
  item: TocItem
  children: TocTreeNode[]
}

/** 把扁平的 # / ## / ### 列表按 level 组织成树。 */
function buildTocTree(items: TocItem[]): TocTreeNode[] {
  const roots: TocTreeNode[] = []
  const stack: TocTreeNode[] = []
  items.forEach((item, i) => {
    const node: TocTreeNode = { key: `${i}:${item.level}:${item.text}`, item, children: [] }
    while (stack.length && stack[stack.length - 1].item.level >= item.level) stack.pop()
    if (stack.length) stack[stack.length - 1].children.push(node)
    else roots.push(node)
    stack.push(node)
  })
  return roots
}


/**
 * ★★ **笔记编辑页**（`/p/:projectRef/notes/new` · `/p/:projectRef/notes/:noteId/edit`）⚠
 *
 * ## ★★★ 为什么从弹窗改成独立页面
 *
 * 所有者（2026-10-23，逐字）：「**编辑markdown文档不要整一个弹窗了，直接一个新页面。
 * 弹窗太挤了。**」
 *
 * ```
 * 弹窗（旧）：宽 760，正文区高 300 左右 —— * 写长文像在邮票上写字 ⚠
 * 页面（新）：整屏高度，正文跟随视口 —— * 写长文、看结构都舒服 ✅
 * ```
 *
 * ## ★ 入口
 *
 * ```
 * 新建：/p/<ref>/notes/new?node=<nodeId>
 * 编辑：/p/<ref>/notes/<noteId>/edit
 * ```
 *
 * ## ⚠ 口径（与旧弹窗一致，别丢）
 *
 * | # | 口径 | 依据 |
 * |---|---|---|
 * | ① | `kind` 五选一固定（⛔ 不让用户自定义） | `B201` |
 * | ② | 标题可留空（后端自动取正文前几字） | `B187` |
 * | ③ | 「私有」开关默认开（即公开） | `B187` |
 * | ④ | 保存后段落由后端重算 ⇒ 跳回阅读页拿新 blocks | `B203③` |
 * | ⑤ | ⚠ 图片上传**不提供**（站内不存图片文件） | 所有者 2026-10-23 |
 */
/** ★ SPA 的 basename（`/app`）—— * 与 `main.tsx` 的 BrowserRouter 同源 ⚠ */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, '')

/** ★ 去掉路径开头的 basename（* 已经是路由相对路径时原样返回）⚠ */
function stripBase(path: string): string {
  if (!BASE) return path
  if (path === BASE) return '/'
  if (path.startsWith(`${BASE}/`)) return path.slice(BASE.length)
  return path
}


/** ★ 2026-11-09：嵌进工作区容器时的可选参数（⛔ 不改任何业务逻辑） */
export interface NoteEditEmbeddedProps {
  projectRef?: string
  noteRef?: string
  nodeId?: number
  parent?: string
  onNavigate?: (path: string) => void
  toolsSlotId?: string
  /** ★ 2026-11-11 合一：容器打开时指定初始视图（read=阅读视图 / edit=编辑） */
  initialMode?: 'edit' | 'read'
  /**
   * ★★ 容器关闭 tab 前调用：把正文落盘（⛔ 不弹确认框、⛔ 不改标题）。
   *   和仿写的「关 tab 前 flushSave」是同一件事。
   */
  registerClose?: (fn: () => Promise<void>) => void
  /**
   * ★★ 把「有没有未保存的修改」和「当前标题」告诉容器 ——
   *   tab 上那个小黑点（和仿写同一个）就靠它。
   */
  onNoteState?: (s: { dirty: boolean; title: string }) => void
}

export default function NoteEditPage(embedded?: NoteEditEmbeddedProps) {
  // ★★ React 即使 <NoteEditPage /> 不写 props，也会传一个空对象 {}（truthy）⚠
  //   必须按「有没有实际字段」判断，否则独立路由会被误当成内嵌页
  const isEmbedded = !!embedded && Object.keys(embedded).length > 0
  const { projectRef: routeProject = '', noteId: routeNoteId } = useParams()
  const [sp] = useSearchParams()
  const routerNav = useNavigate()
  const nav = embedded?.onNavigate ?? routerNav

  // ★ embedded 时改由容器注入（此时 URL 仍是项目/图谱页，query 里没有 node/parent）
  const projectRef = embedded?.projectRef ?? routeProject
  const noteId = embedded?.noteRef ?? routeNoteId
  const editing = Boolean(noteId)
  // ★ 路由这一段是**笔记 ref**（* 不是自增 pk）⚠
  const id = noteId ?? null
  // ★ 新建时 node 从 query 来；没带就用「最近选中的节点」兜底
  //   （直接输网址 / 命令面板等入口不该再报「缺少节点信息」）
  const nodeId =
    (embedded?.nodeId ?? Number(sp.get('node') || 0)) || ribbonActions().currentNodeVid || 0
  // ★ 深入：从父卡进来时带着全局卡片 id，保存时挂成子代
  const parentCard = embedded?.parent ?? sp.get('parent') ?? ''
  const slotId = embedded?.toolsSlotId
  /** ★ 深入自哪张卡（跨项目也能显示标题） */
  const [parentInfo, setParentInfo] = useState<CardInfo | null>(null)
  useEffect(() => {
    if (!parentCard) return
    let alive = true
    personalApi
      .cardInfo([parentCard])
      .then((d) => {
        if (alive) setParentInfo(d.cards[parentCard] || null)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [parentCard])
  // ★★ 来源页（* 从节点面板进来时带）：保存后回跳 ⚠
  //   · · ⛔ 只接受站内相对路径 —— 防开放重定向 ⚠
  //   · · ⚠★ 必须**剥掉 SPA 的 basename**（`/app`）：
  //       `location.pathname` 是浏览器地址、含 `/app`，
  //       而 `nav('/app/p/…')` 会被路由再叠一层 ⇒ `/app/app/p/…`
  //       ⇒ 匹配不到任何路由 ⇒ 掉回首页（所有者实测踩到）⚠
  // ★ embedded 时不认 from：保存后应切到容器内的「阅读」标签，
  //   而不是跳回外层来源页
  const rawFrom = isEmbedded ? '' : sp.get('from') || ''
  const from = rawFrom.startsWith('/') && !rawFrom.startsWith('//') ? stripBase(rawFrom) : ''

  const noteQ = useNote(projectRef, id, nodeId)
  const note = noteQ.data?.note

  // ★ 挂载点徽标颜色：按 anchorVid 找节点 kind，颜色仍取自 lib/kindLabel 唯一表。
  const anchorNodesQ = useGraphNodes(projectRef, { limit: 500, enabled: !!projectRef })

  // ★ 改锚点（D125）：每篇必须挂在某个节点上，挂错了能两步改掉
  const [anchorOpen, setAnchorOpen] = useState(false)
  const anchorSnap = noteQ.data?.note?.node_snapshot
  const anchorVid = Number(anchorSnap?.vid || 0)
  const anchorLabel = anchorSnap?.name || (anchorVid ? `节点 #${anchorVid}` : '未挂载')

  /**
   * ★ 新建时的默认类型：优先 `?kind=`（侧栏右键「新建小结」等入口带过来），
   *   否则 flash（灵感一闪）。⚠ 编辑已有笔记时下面会用 note.kind 覆盖。
   */
  const [kind, setKind] = useState<NoteKind>(() => {
    const k = (sp.get('kind') || '').trim()
    return (NOTE_KINDS as readonly string[]).includes(k) ? (k as NoteKind) : 'flash'
  })
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [isPublic, setIsPublic] = useState(true)
  const [err, setErr] = useState('')
  const [hint, setHint] = useState('')
  // ★ 保存确认弹窗（`D112` 补）⚠
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [suggested, setSuggested] = useState('')
  const [pendingText, setPendingText] = useState('')

  // ★ 问答面板
  // ★ 标签栏跟着标题走：新建时「新笔记」，输入后实时改。
  //   ⚠ draftTitle 是保存对话框里那个「名字（可改）」，才是最终存进后端的；
  //     顶部输入框 title 只是它的初值，两者都要跟着变。
  //   ⚠ 必须放在 draftTitle 声明之后（否则 TDZ）
  const loc = useLocation()
  // ★ 入口已用真实标题开标签；这里只在编辑中改名时同步（加载中别用「新笔记」盖掉）
  useEffect(() => {
    if (isEmbedded) return
    const name = draftTitle.trim() || title.trim()
    if (name) setTabTitle(loc.pathname, name)
  }, [draftTitle, title, loc.pathname, isEmbedded])
  // ★ 字数（`D129`）：**停止输入 1 秒**后算一次 —— 所有者明确要求，⛔ 不许每击键算 ⚠
  const [chars, setChars] = useState(0)
  const countTimer = useRef<number | null>(null)
  /**
   * ★★★ 写作区目录（`D131` · 2026-10-27）⚠
   *
   * 所有者：「**写作区加个目录，可折叠的，更好一点**」
   *
   * ⚠ 目录跟着**字数那次 1 秒防抖**一起更新 —— 同一份 markdown，一次计算，
   *   ⛔ 不为它单独再接一个 onChange（那会多一次整篇序列化）⚠
   */
  const [heads, setHeads] = useState<TocItem[]>([])
  const { collapsed: tocFolded, toggle: toggleToc } = useCollapsed('edit-toc')
    const [collapsedTocNodes, setCollapsedTocNodes] = useState<Set<string>>(() => new Set())
    const tocTree = useMemo(() => buildTocTree(heads), [heads])
  /** ★ 初值灌进编辑器**只做一次**（* 否则一改就重建编辑器、光标丢失）⚠ */
  const [ready, setReady] = useState(!editing)
  const editorApi = useRef<MilkdownEditorApi | null>(null)
    const noteCaretOwner = `note:${noteId || "new"}`
    const reportCaret = useCallback(() => {
      const caret = editorApi.current?.getCaret?.() || { line: 1, column: 1 }
        publishCaretStatus({
          ...caret,
          language: 'Markdown',
          encoding: 'UTF-8',
          eol: 'LF',
          name: note?.title || '',
          owner: noteCaretOwner,
          })
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [noteCaretOwner])

    useEffect(() => {
      reportCaret()
      return () => {
        // ★ 只清自己，避免切 tab 时把新编辑器的状态清掉。
          clearCaretStatus(noteCaretOwner)
      }
    }, [reportCaret, noteCaretOwner])

  // ★ 2026-11-11（所有者：「阅读和编辑合一，像 obsidian」）：同一页内切换
  //   编辑（所见即所得）/ 阅读（只读沉浸 + 段评气泡），⛔ 不跳路由、⛔ 不丢未保存
  const [mode, setMode] = useState<'edit' | 'read'>(embedded?.initialMode ?? 'edit')

  // ★ 2026-11-11 还原阅读视图版式：标题字号按长度分档（与 NotePage 同款）
  const titleSize = (len: number): number => {
    if (len <= 12) return 26
    if (len <= 18) return 24
    return 22
  }

  const create = useCreateNote(projectRef)
  const update = useUpdateNote(projectRef, id, nodeId)
  const del = useDeleteNote(projectRef, nodeId)
  const busy = create.isPending || update.isPending || del.isPending

  /**
   * ★★ 字数统计（`D129` · 2026-10-27）⚠
   *
   * ⚠ 所有者：「**要加字数统计，停止输入一秒后计数就行，不要弄出抖动**」
   *
   * ⚠ 这次接 `onChange` 是**安全**的，和 `D128` 那个抖动不是一回事：
   *   · · 这里**只更新 `chars`**，⛔ 绝不回写 `body`
   *   · · 而 `MilkdownEditor` 的 `initial={body}` 因此**永远不变**
   *     ⇒ `useEditor` 的依赖不变 ⇒ 编辑器不会被重建 ✅
   *   · · 再加上 1 秒防抖：长文连打时也不会频繁重渲染 ⚠
   */
  // ★★ 行内补全：DOM 用户活动驱动；停止 1 秒后请求；新活动取消旧请求。
  //   ⚠ 用简单递增计数：打开笔记 / 长时间空闲归零即可。
  const [ghostText, setGhostText] = useState('')
  const ghostTimer = useRef(0)
  const ghostIdleTimer = useRef(0)
  const ghostGenerationRef = useRef(0)
  const lastAskedRef = useRef('')
  const ghostAbortRef = useRef<AbortController | null>(null)
  const kindRef = useRef(kind)
  kindRef.current = kind

  const GHOST_IDLE_RESET_MS = 10 * 60 * 1000

  /** 取消当前补全：计数 +1、停 timer、abort 请求、隐藏灰字 */
  const cancelGhost = useCallback(() => {
    ghostGenerationRef.current += 1
    window.clearTimeout(ghostTimer.current)
    ghostAbortRef.current?.abort()
    setGhostText('')
  }, [])

  /** 彻底重置：打开笔记 / 长时间空闲时把计数归零 */
  const resetGhost = useCallback(() => {
    ghostGenerationRef.current = 0
    window.clearTimeout(ghostTimer.current)
    ghostAbortRef.current?.abort()
    lastAskedRef.current = ''
    setGhostText('')
  }, [])

  /** 长时间没操作也重置一次，避免 lastAskedRef 长期堆积 */
  const armGhostIdleReset = useCallback(() => {
    window.clearTimeout(ghostIdleTimer.current)
    ghostIdleTimer.current = window.setTimeout(resetGhost, GHOST_IDLE_RESET_MS)
  }, [resetGhost])

  const runGhost = useCallback(async (generation: number, force = false) => {
    const api = editorApi.current
    if (!api || !projectRef || !nodeId) return
    if (generation !== ghostGenerationRef.current) return
    if (api.isComposing()) return
    const ctx = api.getContext()
    if (!ctx.ready || (!force && !ctx.atEnd)) return
    const before = ctx.context.trim()
    if (before.length < 2) return

    const askKey = `${kindRef.current}|${before}`
    if (!force && askKey === lastAskedRef.current) return
    lastAskedRef.current = askKey

    ghostAbortRef.current?.abort()
    const ac = new AbortController()
    ghostAbortRef.current = ac
    try {
      const r = await personalApi.aiComplete(
        projectRef,
        { vid: nodeId, before, kind: kindRef.current },
        ac.signal,
      )
      // 只认最后一次请求；重置 / 新输入都会让 generation 变化。
      if (generation !== ghostGenerationRef.current) return
      if (api.isComposing()) return
      if (r.text) setGhostText(r.text)
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return
      if (generation === ghostGenerationRef.current) lastAskedRef.current = ''
    }
  }, [projectRef, nodeId])

  const handleGhostActivity = useCallback(() => {
    cancelGhost()
    const generation = ghostGenerationRef.current
    ghostTimer.current = window.setTimeout(() => void runGhost(generation), 800)
    armGhostIdleReset()
  }, [cancelGhost, armGhostIdleReset, runGhost])

  /** 主动触发：Ctrl/Cmd+Space，立即请求，绕过 atEnd / lastAsked 限制。 */
  const triggerGhost = useCallback(() => {
    cancelGhost()
    const generation = ghostGenerationRef.current
    void runGhost(generation, true)
    armGhostIdleReset()
  }, [cancelGhost, armGhostIdleReset, runGhost])

  // 卸载时清掉未触发的定时器 + 取消在飞的请求（换笔记/关页不留尾巴）
  useEffect(
    () => () => {
      window.clearTimeout(ghostTimer.current)
      ghostAbortRef.current?.abort()
    },
    [],
  )

  const scheduleCount = (md: string) => {
    if (countTimer.current) window.clearTimeout(countTimer.current)
    countTimer.current = window.setTimeout(() => {
      setChars(md.replace(/\s/g, '').length)
      setHeads(extractToc(md))
    }, 1000)
  }

  useEffect(() => {
    return () => {
      if (countTimer.current) window.clearTimeout(countTimer.current)
    }
  }, [])

  // ★ 编辑模式：数据到了才灌初值
  useEffect(() => {
    if (!editing || ready || !note) return
    setKind(note.kind)
    setTitle(note.title ?? '')
    setBody(note.body ?? '')
    setIsPublic(note.is_public)
    setChars((note.body ?? '').replace(/\s/g, '').length)
    setHeads(extractToc(note.body ?? ''))
    setReady(true)
  }, [editing, ready, note])

  // ★ 拖/粘图片的提示 4 秒后消失
  useEffect(() => {
    if (!hint) return
    const t = setTimeout(() => setHint(''), 4000)
    return () => clearTimeout(t)
  }, [hint])

  const back = () => {
    if (editing && id) nav(`/p/${encodeURIComponent(projectRef)}/notes/${id}`)
    else nav(`/p/${encodeURIComponent(projectRef)}`)
  }

  // ★ 菜单栏「笔记」动作：只注册函数，不注册 JSX。

  /**
   * ★★★ 点「保存」→ **先弹确认**（`D112` 补 · 2026-10-27）⚠
   *
   * 所有者原话（逐字）：
   *   「**你那个写作页面，抖动太厉害了，不要每次输入都记录了，
   *     否则遇到不兼容的浏览器就完蛋了。用户点击保存后，再弹出标题确认就好。**」
   *
   * ⚠ 为什么必须改：以前 `onChange` 把正文写回 state，
   *   而编辑器是 `<MilkdownEditor initial={body}>`、`useEditor` 只依赖 `initial`
   *   ⇒ **每敲几下就把编辑器销毁重建一次**（抖动的真正原因）⚠
   *
   * ⇒ 现在**写的时候不回写 initial**，只在保存那一刻读一次正文，
   *   顺手算出默认名字，弹窗里让人看一眼、可改 ✅
   */
  const requestSave = () => {
    setErr('')
    // ★★ 正文从**编辑器**读（* Milkdown 序列化结果），* 原样保存、⛔ 不 trim ⚠
    const text = editorApi.current?.getMarkdown() ?? body
    if (!text.trim()) {
      setErr('正文不能为空')
      // ★ 顺手把光标送回正文，* 用户不用再自己找地方点 ⚠
      const el = document.querySelector<HTMLElement>('.milkdown-editor .ProseMirror')
      // ⚠ preventScroll：* 否则浏览器会把页面滚回正文，把按钮旁的提示挤出视口 ⚠
      el?.focus({ preventScroll: true })
      return
    }
    if (!editing && !nodeId) {
      setErr('缺少节点信息，无法新建笔记（请从节点面板进入）')
      return
    }
    // ★ 默认名字：手写优先，否则按正文首行推导（`D112`）⚠
    const auto = autoTitle(text)
    const fallback = title.trim() || auto
    setPendingText(text)
    setSuggested(auto)
    setDraftTitle(fallback)
    setConfirmOpen(true)

    // ★★ 对话框开着的这段时间让 AI 起个更贴切的标题：
    //   失败/没配模型就沿用「正文前几字」（⛔ 静默，不为起标题打断保存）
    if (projectRef) {
      void (async () => {
        try {
          const r = await personalApi.aiTitle(projectRef, { body: text, kind })
          const t = r.title.trim()
          if (!t) return
          // ⚠ 用户已经自己改过就不覆盖
          setDraftTitle((cur) => (cur === fallback ? t : cur))
          setSuggested((cur) => (cur === auto ? t : cur))
        } catch {
          /* 静默：保持正文截取 */
        }
      })()
    }
  }

  const noteMenuRef = useRef({ requestSave, toggleToc })
  noteMenuRef.current = { requestSave, toggleToc }
  useEffect(() => {
    patchRibbon({
      saveNote: () => noteMenuRef.current.requestSave(),
      toggleNoteMode: () => setMode((m) => (m === 'edit' ? 'read' : 'edit')),
      toggleOutline: () => noteMenuRef.current.toggleToc(),
    })
    return () => clearRibbon(['saveNote', 'toggleNoteMode', 'toggleOutline'])
  }, [])

  const save = async () => {
    const text = pendingText
    // ★ 名字和推导值一致 ⇒ 传空，让后端自己截（* 语义仍是「自动」）⚠
    const finalTitle = draftTitle.trim() === suggested ? '' : draftTitle.trim()
    try {
      /**
       * ★★ 字段级保存：已有笔记「保存」只写正文。
       *   kind / node_vid 都只在用户点对应按钮时单独 PATCH；
       *   ⛔ 不许每次保存正文都把 kind 重复写一遍。
       */
      let data: Awaited<ReturnType<typeof update.mutateAsync>> | undefined
      if (editing) {
        data = await update.mutateAsync({ body: text })
        savedRef.current.text = text
        if (finalTitle !== savedRef.current.title) {
          data = await update.mutateAsync({ title: finalTitle })
          savedRef.current.title = finalTitle
        }
      } else {
        const origin = String(noteQ.data?.note?.origin || 'human') as
          | 'human'
          | 'ai-draft'
          | 'ai-edited'
        data = await create.mutateAsync({
          kind,
          title: finalTitle,
          body: text,
          node_vid: nodeId,
          is_public: isPublic,
          parent: parentCard || undefined,
          origin,
        })
      }

      // ★★ 保存成功先关确认弹窗（合一页不跳路由，弹窗不会随组件卸载自动消失）⚠
      setConfirmOpen(false)

      // ★★ 写完**立刻**记下位置（`D120` 补口 · 2026-10-27）⚠
      //   · · 停留计时只覆盖「读了一会儿」，⛔ 覆盖不到「停 5 秒写一条就走」⚠
      //   · · 用返回的锚点快照，⛔ 不要再查一次节点 ⚠
      const snap = data?.note?.node_snapshot
      if (snap?.vid) markResume(projectRef, snap.vid, snap.name)
      const realTitle = data.note?.title || draftTitle.trim() || '新笔记'
      // ★★ 保存后把弹窗里改过的名字同步给标签栏：当前编辑标签 + 已打开的阅读页标签
      setTabTitle(loc.pathname, realTitle)
      if (data.note?.ref) {
        setTabTitle(`/p/${encodeURIComponent(projectRef)}/notes/${data.note.ref}`, realTitle)
      }
      if (!isEmbedded) {
        // ★ 有 from ⇒ 回原处（* 节点面板）；否则回阅读页
        //   · · 阅读页要用后端重算后的 blocks（* 段评锚点）⚠
        const target = from || `/p/${encodeURIComponent(projectRef)}/notes/${data.note.ref}`
        // ★★ 保存后让当前标签**原地变成真实笔记名**（Obsidian 口径）。
        const targetPath = target.split('?')[0]
        if (from) {
          closeTab(loc.pathname)
        } else {
          replaceTab(loc.pathname, targetPath, realTitle)
        }
        nav(target)
      } else {
        // ★ 容器内合一页（Obsidian 式）：保存后停在同一页的阅读视图，⛔ 不跳路由
        setBody(text)
        setMode('read')
      }
    } catch (e) {
      setErr(errorMessage(e))
    }
  }

  /**
   * ★★ 自动保存（嵌入右栏时使用，对应「没有保存按钮」）。
   *
   * ## 为什么用 savedRef 而不是 state
   * `MilkdownEditor` 的 `initial={body}` 一旦变化就会**重建编辑器**（光标丢失）。
   * 所以这里只记「已落盘的内容」，⛔ 绝不 setBody。
   */
  /**
   * ★★ 已落盘的基线：**正文 + 标题**。
   *   ⛔ 只记正文的话，光改标题会被「正文没变」判掉，永远存不进去。
   */
  /** ★ 有未保存的修改 ⇒ tab 上显示「●」（与仿写一致） */
  const [dirty, setDirty] = useState(false)

  const savedRef = useRef({ text: '', title: '' })
  const noteKey = noteQ.data?.note?.ref || ''
  useEffect(() => {
    // 打开 / 切换笔记：补全状态彻底归零。
    resetGhost()
    armGhostIdleReset()
    const n = noteQ.data?.note
    if (!n) return
    // 只在「打开 / 切换笔记」时设基线，⛔ 别跟着输入变（否则永远判成"没改"）
    savedRef.current = { text: body, title: n.title || '' }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteKey, resetGhost, armGhostIdleReset])

  const doAutoSave = useCallback(
    async (md: string) => {
      if (!editing || !noteQ.data?.note) return
      const t = title.trim()
      // ★ 正文和标题都没变才跳过（只改标题也要存）
      if (md === savedRef.current.text && t === savedRef.current.title) return
      try {
        // ★★ 字段级自动保存：正文一次、标题一次；
        //   ⛔ 不再把 kind / node_vid / is_public / origin 跟着正文反复写。
        if (md !== savedRef.current.text) {
          await update.mutateAsync({ body: md })
          savedRef.current.text = md
        }
        if (t !== savedRef.current.title) {
          // ★ 空串交给后端 auto_title 兜底。
          await update.mutateAsync({ title: t })
          // ★ 基线记「本地输入的原值」，空串时别被后端自动名带偏导致反复 patch。
          savedRef.current.title = t
        }
        setDirty(false)
        setErr('')
      } catch (e) {
        setErr(errorMessage(e))
        // ⚠ 抛出去 —— 关闭 tab 时容器要知道「没存成」，别静默关掉
        throw e
      }
      },
      [editing, title, update, noteQ.data],
      )

  /**
   * ★★ 保存调度交给 useAutoSave（和仿写**同一份实现**）。
   *   `save()` 从编辑器读最新正文 —— ⛔ 不读 state（Milkdown 不回写）。
   */
  const { schedule: scheduleAutoSave } = useAutoSave(async () => {
    if (!isEmbedded || !editing || !noteQ.data?.note) return
    await doAutoSave(editorApi.current?.getMarkdown() ?? body)
  })

  // ★ 把 dirty / 标题上报给容器（tab 的小黑点与名字都靠它）
  const stateCbRef = useRef(embedded?.onNoteState)
  stateCbRef.current = embedded?.onNoteState
  useEffect(() => {
    stateCbRef.current?.({ dirty, title })
  }, [dirty, title])

  /** ★ 关闭 tab 前落盘（立刻写，不等防抖） */
  const flushOnClose = async () => {
    if (!isEmbedded || !editing || !noteQ.data?.note) return
    await doAutoSave(editorApi.current?.getMarkdown() ?? body)
  }

  // ★ 把 flush 交给容器（右栏 tab 关闭时调）
  const flushRef = useRef(flushOnClose)
  flushRef.current = flushOnClose
  const registerClose = embedded?.registerClose
  useEffect(() => {
    registerClose?.(() => flushRef.current())
  }, [registerClose])

  const remove = async () => {
    if (!note) return
    const ok = window.confirm(
      `删除「${note.title || '（无标题）'}」？\n删除后不可恢复。`,
    )
    if (!ok) return
    try {
      await del.mutateAsync(note.ref)
      nav(`/p/${encodeURIComponent(projectRef)}`)
    } catch (e) {
      setErr(errorMessage(e))
    }
  }

  const toggleTocNode = useCallback((key: string) => {
    setCollapsedTocNodes((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  // ---- 编辑模式：加载 / 失败 ----
  if (editing && noteQ.isLoading) {

    return (
      <NoteShell embedded={isEmbedded ? embedded : undefined} title="编辑笔记">
        <div className="faint" style={{ fontSize: 13 }}>
          加载中…
        </div>
      </NoteShell>
    )
  }
  if (editing && (noteQ.isError || !note)) {
    return (
      <NoteShell embedded={isEmbedded ? embedded : undefined} title="编辑笔记">
        <div className="card" style={{ padding: 24 }}>
          <div className="faint" style={{ fontSize: 12.5 }}>
            这篇笔记打不开 —— 可能已被删除，或者你没有权限。
          </div>
          <div className="mt-4">
            <Button onClick={back}>返回</Button>
          </div>
        </div>
      </NoteShell>
    )
  }

  // ★★ 2026-10-26：**去掉页头大字「编辑笔记」**（所有者：
  //   「编辑页也是一样，有个黑色大字编辑笔记也去掉，解放这部分空间给纸张」）⚠
  //   · · 这个标题只是重复"你正在编辑"，没有信息量 ⚠
  //   · · 编辑态和新建态的切换，靠纸里的类型条和按钮文字已经能看出来 ✅
  // ★★ 纸张描边跟着当前类别走（`D132`）—— 类别挪到底栏后，靠边框颜色自报身份 ⚠
  const renderTocNode = (node: TocTreeNode): ReactNode => {
    const hasChildren = node.children.length > 0
    const collapsed = collapsedTocNodes.has(node.key)
    return (
      <div key={node.key}>
        <div className="toc-node-row">
          {hasChildren ? (
            <button
              type="button"
              className="toc-twisty"
              title={collapsed ? '展开子标题' : '收起子标题'}
              onClick={() => toggleTocNode(node.key)}
            >
              {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : (
            <span className="toc-twisty-spacer" />
          )}
          <button
            type="button"
            className={`toc-node-label lv${Math.min(node.item.level, 3)}`}
            title={node.item.text}
            onClick={() => scrollToHeading(node.item.text, node.item.level, '.milkdown .ProseMirror')}
          >
            {node.item.text}
          </button>
        </div>
        {hasChildren && !collapsed && (
          <div className="toc-children">
            {node.children.map(renderTocNode)}
          </div>
        )}
      </div>
    )
  }

  const titleText = title || note?.title || '（无标题）'
    const anchorKind = anchorNodesQ.data?.items.find((n) => n.vid === anchorVid)?.kind || ''
    const anchorColor = nodeKindColor(anchorKind)
  /** 编辑 / 阅读共用的元信息行：保留彩色 kind 徽章 + 纯文字挂载点。 */
  const metaRow = (kindEditable: boolean): ReactNode => {
    const plainButton: React.CSSProperties = {
      fontSize: 12,
      display: 'inline-flex',
      alignItems: 'center',
      height: 22,
      padding: '0 6px',
      whiteSpace: 'nowrap',
      border: 0,
      borderRadius: 0,
      background: 'transparent',
      color: 'var(--text-sub, #475569)',
      cursor: 'pointer',
    }
      const kindColor = KIND_META[kind].color
      const badgeStyle: React.CSSProperties = {
        fontSize: 11.5,
        display: 'inline-flex',
        alignItems: 'center',
        height: 20,
        padding: '0 8px',
        whiteSpace: 'nowrap',
        borderRadius: 999,
        border: `1px solid ${kindColor}`,
        background: `${kindColor}14`,
        color: kindColor,
        cursor: 'pointer',
      }

    return (
      <div className="note-meta">
        {kindEditable ? (
          <button
            type="button"
            title="点击切换类型"
            onClick={() => {
              const i = NOTE_KINDS.indexOf(kind)
              const next = NOTE_KINDS[(i + 1) % NOTE_KINDS.length]
              setKind(next)
              cancelGhost()
              // ★ 类型单独落库；⛔ 不跟正文保存混在一起。
              if (editing && noteQ.data?.note) {
                void update.mutateAsync({ kind: next }).catch((e) => setErr(errorMessage(e)))
              }
            }}
            style={badgeStyle}
          >
            {KIND_META[kind].label}
          </button>
        ) : (
          <span style={{ ...badgeStyle, cursor: 'default' }}>
            {KIND_META[kind].label}
          </span>
        )}
        <button
          type="button"
          title="挂错了？点这里改到别的节点"
          onClick={() => setAnchorOpen(true)}
          style={{
              ...badgeStyle,
              border: `${kindKnown(anchorKind) ? '1px solid' : '1px dashed'} ${anchorColor}`,
              background: `${anchorColor}14`,
              color: anchorColor,
            }}
        >
          {anchorLabel}
        </button>
      </div>
    )
  }


  return (
    <NoteShell embedded={isEmbedded ? embedded : undefined}>
      {/* ★★★ 顶栏工具条（公共组件 PageBar）⚠ */}
      <PageBar slotId={slotId}>
        {/* ★ 与阅读页同款：顶栏大纲开关（高亮 = 面板展开） */}
        <RailButton
          icon={<ListTree size={13} />}
          label="大纲"
          title={tocFolded ? '显示大纲（目录）' : '隐藏大纲（目录）'}
          active={!tocFolded}
          onClick={toggleToc}
        />
        {mode === 'edit' ? (
          <RailButton
            icon={<BookOpenText size={13} />}
            label="阅读视图"
            title="切换为只读阅读视图（不丢失未保存内容）"
            onClick={() => {
              const text = editorApi.current?.getMarkdown() ?? body
              setBody(text)
              setHeads(extractToc(text))
              setMode('read')
            }}
          />
        ) : (
          <RailButton
            icon={<Pencil size={13} />}
            label="编辑"
            title="切换为编辑"
            onClick={() => setMode('edit')}
          />
        )}
      </PageBar>


      <AnchorPicker
        open={anchorOpen}
        projectRef={projectRef}
        currentVid={anchorVid}
        onClose={() => setAnchorOpen(false)}
        onPick={(vid) => {
          setAnchorOpen(false)
          update.mutate({ node_vid: vid })
        }}
      />

      {/* ★ 从父卡深入进来：标明来源，可点回去 */}
      {parentCard && (
        <div
          className="faint"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 18px',
            fontSize: 11.5,
            borderBottom: '1px solid var(--card-border)',
          }}
        >
          ↳ 深入自 {parentInfo ? `《${parentInfo.title || '无标题'}》` : parentCard}
          {parentInfo && (
            <button
              type="button"
              className="code-icon-btn"
              onClick={() =>
                nav(
                  `/p/${encodeURIComponent(parentInfo.project_ref)}/notes/${parentInfo.ref}`,
                )
              }
            >
              打开
            </button>
          )}
          <span>· 新卡空白</span>
        </div>
      )}

      {/* ★★★ 写作区两栏（`D131`）：纸 ＋ 右大纲面板（顶栏开关整块收起）⚠
          · · 目录是正文里的 `#` / `##` / `###`（⛔ 不含名字）
          · · 折叠状态记在本地，下次打开还是收着的 ⚠
          · · 2026-11-09 目录移到右边（CSS 交换列 + order，DOM 顺序不变） */}
      {/* ★★ 2026-11-11：内层改用统一的 SplitPane（嵌套二分页）
          · 折叠走 collapsed 接口；隐藏按钮仍用顶栏「大纲」/ 面板 × */}
      <SplitPane
        className="note-edit-layout"
        fixed="right"
        initial={220}
        min={180}
        otherMin={240}
        collapsed={tocFolded}
      >
        {/* ★ 2026-11-11（所有者：「外面这个橙色框不要了，看着很怪」）
            ⛔ 去掉类别色描边（2px + 同色淡光）：贴边分页后纸已是平铺面板，
              再套一圈橙框很突兀。类别信息仍由右上角角标 + 底栏胶囊承担。
            ⚠ position:relative 必须留：右上角角标用它定位 */}
        <div className="card note-body-card">
        {mode === 'edit' && (<>
        {/* ② 名字 —— 与阅读页 note-title 同款：居中大字、可编辑 ⚠
            · · 不强制填（`D112`：名字只是身份，⛔ 不是文章标题）⚠ */}
        <input
          id="note-title"
          maxLength={60}
          placeholder="名字（可留空）"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value)
            // ★ 改了名字也要落盘（和正文同一套防抖，⛔ 不然目录里永远是旧名字）
            if (isEmbedded) {
              setDirty(true)
              scheduleAutoSave()
            }
          }}
          style={{
            width: '100%',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            textAlign: 'center',
            fontSize: titleSize(title.length),
            fontWeight: 600,
            color: 'var(--text-main)',
            fontFamily: 'var(--font-ui)',
            padding: '2px 0 10px',
            marginBottom: 6,
          }}
        />
        {metaRow(isEmbedded)}
        {/* ★ 嵌入时底栏不渲染 ⇒ 错误提示放这里，⛔ 不能静默 */}
        {isEmbedded && err && (
          <span style={{ fontSize: 11, color: 'var(--err)', lineHeight: 1.5 }}>
            {err}
          </span>
        )}

        {/* ③ 正文 —— ★ 无边框、无标签，直接铺在纸上（* 和阅读页的纸一致）⚠ */}
        {ready && (
          <>
          {/* ★★ 读写两种模式都要能发起：按钮不能只放在阅读模式的 meta 行里 */}
          <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center' }}>
          </div>
          <MilkdownEditor
            initial={body}
            apiRef={editorApi}
            onRejectUpload={() => setHint('暂不支持上传图片（站内不存放图片文件）。')}
            ghostText={ghostText}
            onAcceptGhost={() => {
              const text = ghostText
              if (!text) return
              editorApi.current?.insertText(text)
              handleGhostActivity()
            }}
            onDismissGhost={cancelGhost}
            onUserActivity={handleGhostActivity}
            onForceGhost={triggerGhost}
              onCaretMove={reportCaret}
            onChange={(md: string) => {
              // 保存 / 字数仍旧跟随 markdownUpdated；补全调度不在这里。
              scheduleCount(md)
              if (isEmbedded) {
                setDirty(true)
                scheduleAutoSave()
              }
            }}
          />
          </>
        )}
        {hint && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--err)' }}>{hint}</div>}

        {/* ④⑤ 底部常驻操作栏 —— ★★ 元信息（类型 / 公开）从正文上方**沉到这里** ⚠
            · · CSDN 也是这么放的：上面写字，下面设置，底栏常驻 ⚠
            · · `position: sticky` ⇒ 正文再长也不用滚到底找按钮 ✅ */}
        {/* ★★ 底栏只在**独立页面**出现（嵌入右栏时用自动保存，不需要保存/取消按钮） */}
        {!isEmbedded && (<>
          <div className="note-edit-bar">
            {/* 类型：默认灵光一闪，⛔ 不点也不影响（`D117` 零决策）⚠ */}
            {NOTE_KINDS.map((k) => {
              const m = KIND_META[k]
              const active = kind === k
              return (
                <button
                  key={k}
                  type="button"
                  title={kindMeta(k).hint}
                  onClick={() => {
                    setKind(k)
                    cancelGhost()
                    // ★ 类型单独落库；⛔ 不跟正文保存混在一起。
                    if (editing && noteQ.data?.note) {
                      void update.mutateAsync({ kind: k }).catch((e) => setErr(errorMessage(e)))
                    }
                  }}
                  style={{
                    padding: '1px 8px',
                    borderRadius: 999,
                    fontSize: 11,
                    lineHeight: '17px',
                    fontFamily: 'var(--font-ui)',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    border: `1px solid ${active ? m.color : 'var(--card-border)'}`,
                    background: active ? `${m.color}1f` : 'transparent',
                    color: active ? m.color : 'var(--text-faint)',
                  }}
                >
                  {m.label}
                </button>
              )
            })}

            {/* ★ 公开 / 私有：个人版只有你一个人 ⇒ 没有"别人能不能看"这回事，整块不渲染 ⚠ */}
          

            {/* ★ 字数：固定宽度 + tabular-nums ⇒ 数字变化时**不推动布局** ⚠ */}
            <span
              className="faint"
              style={{
                fontSize: 11.5,
                marginLeft: 'auto',
                width: 62,
                textAlign: 'right',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              共 {chars} 字
            </span>

            {err && (
              <span style={{ color: 'var(--err)', fontSize: 11.5, lineHeight: 1.4 }}>{err}</span>
            )}

            {editing && note && (
              <button
                type="button"
                className="link-btn"
                disabled={busy}
                onClick={remove}
                title="删除这篇笔记（可从回收站恢复）"
                style={{ color: 'var(--text-faint)' }}
              >
                <Trash2 size={12} /> 删除
              </button>
            )}

            <Button onClick={back} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" loading={busy} onClick={requestSave}>
              {editing ? '保存' : '写下'}
            </Button>
          </div>
        </>)}
        </>)}
        {mode === 'read' && (
          <>
            <h1 className="note-title" style={{ fontSize: titleSize(titleText.length) }}>
              {titleText}
            </h1>
            {metaRow(false)}
            <div id="note-body" className="flex flex-col gap-5">
              <MilkdownLazy text={body} blocks={noteQ.data?.blocks ?? []} />
            </div>
          </>
        )}
        </div>

        {/* ------------------------------------------------------ 大纲（右栏） */}
        <aside className="note-edit-rail">
          <div className="note-rail-card note-toc">
            {/* ★ 面板自己的一行工具条：标题 + ×（Obsidian 口径） */}
            <div className="note-toc-head">
              <h4>大纲</h4>
              <button type="button" onClick={toggleToc} title="关闭大纲（顶栏可再打开）" aria-label="关闭大纲">
                <X size={13} />
              </button>
            </div>
            {heads.length === 0 ? (
              <div className="faint" style={{ fontSize: 11.5, lineHeight: 1.8 }}>
                还没有章节。
                <br />
                正文里用 <code>#</code> 开头写一行，就会出现在这里。
              </div>
            ) : (
                tocTree.map(renderTocNode)
            )}
          </div>
        </aside>
      </SplitPane>


      {/*
        ★★★ 保存确认（`D112` 补 · 2026-10-27）——
        所有者：「用户点击保存后，再弹出标题确认就好。」
        · · 写的时候**一个字都不回写**（那才是抖动的根源）
        · · 到这一步才推导名字，让人看一眼、能改 ✅
      */}
      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={editing ? '保存这篇笔记' : '记下这篇笔记'}
        width={480}
        footer={
          <div className="flex items-center gap-2">
            <div style={{ marginLeft: 'auto' }} />
            <Button onClick={() => setConfirmOpen(false)} disabled={busy}>
              再改改
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void save()}>
              确认{editing ? '保存' : '记下'}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <div>
            <label
              className="block text-xs font-medium tracking-wide text-text-sub mb-1.5"
              htmlFor="confirm-title"
            >
              名字（可改）
            </label>
            <input
              id="confirm-title"
              className="input"
              maxLength={60}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void save()
                }
              }}
            />
          </div>

          {/* ★ 一眼看出「不改的话会叫什么」——⛔ 不给空值，永远有名字 ⚠ */}
          <div
            style={{
              fontSize: 11.5,
              padding: '6px 10px',
              borderRadius: 8,
              background: 'var(--accent-dim)',
              color: 'var(--text-sub)',
              lineHeight: 1.7,
            }}
          >
            留空则按正文首行自动取：
            <b style={{ color: 'var(--text-main)', marginLeft: 4 }}>
              {suggested || '（正文为空）'}
            </b>
            <div style={{ opacity: 0.75, marginTop: 2 }}>
              名字只用于搜索列表和浏览器标签页；正文里的 <code>#</code> 才是章节标题。
            </div>
          </div>
        </div>
      </Modal>
    </NoteShell>
  )
}
