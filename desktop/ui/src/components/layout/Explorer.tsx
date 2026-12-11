/**
 * 左侧栏（EXPLORER）：代码 + 笔记 两组，各自可折叠。
 *
 * 设计（见原型）：像 VS Code 的侧边栏 —— 一个面板里放多个分组，
 * ⛔ 不再用图标栏切换「代码/笔记」（用户：一眼就能看出来，没必要）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import type { Note, NoteKind } from '../../api/types'
import type { FileTreeData, FileTreeNode } from '../../api/code'
import { useNotes } from '../../query/notes'
import { KIND_META, NOTE_KINDS } from '../../lib/kindMeta'
import { useCollapsed } from '../../lib/useCollapsed'
import { ribbonActions } from '../../lib/ribbonBus'
import { personalApi, type BoardItem, type ImitationMeta } from '../../api/personal'
import { ChevronsDownUp, FileCode2, FilePlus2, FileText, LayoutDashboard, RefreshCw } from 'lucide-react'
import FileTree from '../../pages/code/FileTree'

interface ExplorerProps {
  projectRef: string
  /** 代码组数据（由 useCodeData 提供） */
  tree: FileTreeData | null
  treeError: string
  expanded: Set<string>
  onToggleDir: (path: string) => void
  activePath: string
  onPickFile: (path: string) => void
  /** 点笔记 → 父组件决定在哪打开 */
  onOpenNote?: (note: Note) => void
  /** 当前选中节点（用于笔记 / 仿写过滤） */
  selectedVid?: number | null
}

const explorerIconBtn = {
  display: 'inline-grid', placeItems: 'center', width: 22, height: 22,
  border: 0, borderRadius: 4, background: 'transparent',
  color: 'var(--text-faint, #94a3b8)', cursor: 'pointer' as const,
}

function Section({
  title,
  count,
  children,
  defaultOpen = true,
  onContextMenu,
}: {
  title: string
  count?: string
  children: React.ReactNode
  defaultOpen?: boolean
  /** ★ 整块（含标题行）右键 —— 折叠状态下也能弹出菜单（VS Code 行为） */
  onContextMenu?: (e: React.MouseEvent) => void
}) {
  // ★ 折叠状态持久化（⛔ 不再每次打开都弹回默认）
  const { collapsed, toggle } = useCollapsed(`explorer:${title}`, !defaultOpen)
  const open = !collapsed
  return (
    <div
      onContextMenu={onContextMenu}
      style={{
        display: 'flex',
        flexDirection: 'column',
        // ★ 展开的分组平分侧栏剩余高度；折叠的只占标题行
        flex: open ? '1 1 0' : '0 0 auto',
        minHeight: 0,
        borderBottom: '1px solid var(--divider, #eef2f7)',
      }}
    >
      <div
        style={{
          display: 'flex', alignItems: 'center', gap: 6, height: 22, padding: '0 10px',
          flex: 'none',
          fontSize: 11.5, fontWeight: 600, color: 'var(--text-sub, #475569)',
          cursor: 'pointer', userSelect: 'none',
          background: 'var(--surface, #fafbfc)',
        }}
        onClick={toggle}
      >
        <span style={{
          fontSize: 8, color: 'var(--text-faint, #cbd5e1)',
          display: 'inline-block', transition: 'transform .12s',
          transform: open ? 'rotate(90deg)' : 'none',
        }}>▶</span>
        <span>{title}</span>
        <span style={{ flex: 1 }} />
        {count && <span style={{ fontSize: 10, color: 'var(--text-faint, #cbd5e1)' }}>{count}</span>}
      </div>
      {/* ★ 内容区不滚：每个分组是独立「页面」，自己内部滚动（各自一个滑块） */}
      {open && <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>{children}</div>}
    </div>
  )
}

export default function Explorer({
  projectRef,
  tree,
  treeError,
  expanded,
  onToggleDir,
  activePath,
  onPickFile,
  onOpenNote,
  selectedVid,
}: ExplorerProps) {
  const nav = useNavigate()
  const loc = useLocation()
  // ★ 侧栏笔记列表按当前节点过滤；vid=0 才表示全项目（其它页面仍用默认）。
  const notesQ = useNotes(projectRef, { limit: 2000 }, selectedVid ?? 0)

  useEffect(() => {
    if (!projectRef || !selectedVid) {
      setBoards([])
      return
    }
    let alive = true
    personalApi.listBoards(projectRef, selectedVid)
      .then((d) => { if (alive) setBoards(d.items || []) })
      .catch(() => { if (alive) setBoards([]) })
    return () => { alive = false }
  }, [projectRef, selectedVid])
  const [openKind, setOpenKind] = useState<NoteKind | null>(null)
  /** ★ 仿写：正在输入的文件名（null = 没在新建） */
  const [newImitation, setNewImitation] = useState<string | null>(null)
  /** ★ 当前节点的仿写文件（后端返回；编号由后端分配） */
  const [imits, setImits] = useState<ImitationMeta[]>([])
  const [imitErr, setImitErr] = useState('')
  /** ★ 当前节点的白板列表（像笔记一样作为目录分组展示） */
  const [boards, setBoards] = useState<BoardItem[]>([])
  /** ★ 白板分组错误 */
  const [boardErr, setBoardErr] = useState('')
  /** ★ 白板分组右键菜单 */
  const [boardMenu, setBoardMenu] = useState<{ x: number; y: number; target?: BoardItem } | null>(null)
  /** ★ 白板行内重命名 */
  const [renamingBoard, setRenamingBoard] = useState<{ id: string; value: string } | null>(null)
  /** ★ 笔记区错误：新建失败 / 没选节点时在这里显示，⛔ 不塞进仿写区 */
  const [noteErr, setNoteErr] = useState('')
  const qc = useQueryClient()
  const [sectionVersion, setSectionVersion] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  /** Explorer 标题栏：新建笔记（默认小结），沿用右键新建的口径。 */
  const createNoteFromHeader = useCallback(async () => {
    const kind: NoteKind = 'summary'
    const label = KIND_META[kind]?.label || kind
    const vid = selectedVid ?? ribbonActions().currentNodeVid
    if (vid == null) {
      setNoteErr('先在图谱里选一个节点（笔记要挂在节点下）')
      return
    }
    try {
      const re = new RegExp(`^${label}(\d+)$`)
      const maxNo = (notesQ.data ?? []).reduce((mx, it) => {
        const hit = String(it.title || '').match(re)
        return hit ? Math.max(mx, Number(hit[1])) : mx
      }, 0)
      const autoName = `${label}${maxNo + 1}`
      const r = await personalApi.createNote(projectRef, {
        node_vid: vid,
        kind,
        title: autoName,
        body: '',
      } as never)
      const ref = String((r as { note?: { ref?: string } })?.note?.ref || '')
      if (!ref) return
      notesQ.refetch()
      const open = ribbonActions().openNote
      if (open) open({ ref, nodeId: vid, title: autoName })
      else nav(`/p/${encodeURIComponent(projectRef)}/notes/${encodeURIComponent(ref)}/edit`)
    } catch (e) {
      setNoteErr(String((e as Error)?.message || e))
    }
  }, [notesQ, projectRef, selectedVid, nav])


  /** ★ 白板分组右键新建：和笔记一样先建白板，再在右栏 tab 打开。 */
  const createBoardFromMenu = useCallback(async () => {
    setBoardMenu(null)
    setBoardErr('')
    const vid = selectedVid ?? ribbonActions().currentNodeVid
    if (vid == null) {
      setBoardErr('先在图谱里选一个节点（白板要挂在节点下）')
      return
    }
    try {
      const d = await personalApi.newBoard(projectRef, vid)
      setBoards((prev) => [d.item, ...prev.filter((x) => x.id !== d.item.id)])
      ribbonActions().openBoard?.({
        boardId: d.item.id,
        nodeId: vid,
        title: d.item.name || '白板',
      })
    } catch (e) {
      setBoardErr(String((e as Error)?.message || e))
    }
  }, [projectRef, selectedVid])


  /** Explorer 标题栏：折叠全部 Section（useCollapsed 从 localStorage 读初值）。 */
  const collapseAllSections = useCallback(() => {
    for (const title of ['代码', '笔记', '仿写', '白板']) {
      try { localStorage.setItem(`astrolabe.collapsed.explorer:${title}`, '1') } catch { /* ignore */ }
    }
    setSectionVersion((v) => v + 1)
  }, [])
  /**
   * ★ 仿写区右键菜单。
   *   · 空白处右键 ⇒ 只有「新建文件」
   *   · 文件行右键 ⇒ 「重命名 / 删除」
   */
  const [imitMenu, setImitMenu] = useState<{
    x: number
    y: number
    target?: ImitationMeta
  } | null>(null)
  /** ★ 正在重命名的文件（行内输入） */
  const [renaming, setRenaming] = useState<{ no: number; value: string } | null>(null)
  /** ★ 笔记分组的右键菜单（给某个类型新建笔记） */
  const [noteMenu, setNoteMenu] = useState<{
    x: number
    y: number
    kind: NoteKind
    /** ★ 右键点的是某一篇具体笔记（有它就显示「自动取名 / 删除」） */
    note?: { ref: string; title: string; node_id?: number }
  } | null>(null)

  const byKind = useMemo(() => {
    const m = new Map<NoteKind, Note[]>()
    for (const k of NOTE_KINDS) m.set(k, [])
    for (const n of notesQ.data ?? []) {
      const arr = m.get(n.kind)
      if (arr) arr.push(n)
    }
    return m
  }, [notesQ.data])

  const total = notesQ.data?.length ?? 0

  // ★ 切节点后刷新该节点的仿写列表
  const refreshImits = useCallback(async () => {
    if (selectedVid == null) {
      setImits([])
      return
    }
    try {
      const r = await personalApi.listImitations(projectRef, selectedVid)
      setImits(r.items || [])
      setImitErr('')
    } catch (e) {
      setImitErr(String((e as Error)?.message || e))
    }
  }, [projectRef, selectedVid])

  useEffect(() => {
    void refreshImits()
  }, [refreshImits])

  /** Explorer 标题栏：刷新文件树 / 笔记 / 仿写 / 图谱数据。 */
  const refreshExplorer = useCallback(async () => {
    setRefreshing(true)
    try {
      ribbonActions().codeData?.refreshCodeData?.()
      await Promise.all([
        notesQ.refetch(),
        refreshImits(),
        qc.invalidateQueries({ queryKey: ['graph'] }),
      ])
    } finally {
      window.setTimeout(() => setRefreshing(false), 350)
    }
  }, [notesQ, refreshImits, qc])


  // ★ 右键菜单：点外面 / 按 Esc 关掉（仿写 / 笔记两个菜单共用这套）
  useEffect(() => {
    if (!imitMenu && !noteMenu && !boardMenu) return
    const close = () => {
      setImitMenu(null)
      setNoteMenu(null)
      setBoardMenu(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', close)
    }
  }, [imitMenu, noteMenu, boardMenu])

  return (
    <div style={{ height: '100%', width: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden', background: 'var(--bg, #fff)' }}>
        {/* ★ VSCode 风格 Explorer 标题栏 */}
        <div
          style={{
            flex: 'none', height: 35, display: 'flex', alignItems: 'center',
            padding: '0 8px 0 12px', borderBottom: '1px solid var(--card-border)',
            background: 'var(--surface, #fafbfc)',
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 0.4, textTransform: 'uppercase' }}>
            资源管理器
          </span>
          <span style={{ flex: 1 }} />
          <button type="button" title="新建小结" aria-label="新建小结" onClick={() => void createNoteFromHeader()} style={explorerIconBtn}>
            <FilePlus2 size={13} />
          </button>
          <button type="button" title="刷新" aria-label="刷新" onClick={() => void refreshExplorer()} style={explorerIconBtn}>
            <RefreshCw size={13} className={refreshing ? 'animate-spin' : undefined} />
          </button>
          <button type="button" title="折叠全部" aria-label="折叠全部" onClick={collapseAllSections} style={explorerIconBtn}>
            <ChevronsDownUp size={13} />
          </button>
        </div>


        {/* ── 代码 ── */}
        <Section key={"code-" + sectionVersion} title="代码" count={tree ? String(countFiles(tree.items)) : undefined}>
          {treeError ? (
            <div style={{ padding: '4px 12px 10px', fontSize: 11, color: 'var(--err, #ef4444)' }}>{treeError}</div>
          ) : tree ? (
            <FileTree
              items={tree.items}
              activePath={activePath}
              expanded={expanded}
              onToggle={onToggleDir}
              onPick={onPickFile}
            />
          ) : (
            <div style={{ padding: '4px 12px 10px', fontSize: 11, color: 'var(--text-faint, #cbd5e1)' }}>载入中…</div>
          )}
        </Section>

        {/* ── 笔记 ── */}
        <Section key={"notes-" + sectionVersion} title="笔记" count={`${total} 篇`}>
          <div style={{ height: '100%', overflowY: 'auto', minHeight: 0 }}>
          {noteErr && (
            <div style={{ padding: '4px 12px 8px 20px', fontSize: 10.5, color: 'var(--err, #dc2626)' }}>
              {noteErr}
            </div>
          )}
          {NOTE_KINDS.map((k) => {
            const meta = KIND_META[k]
            const list = byKind.get(k) ?? []
            const isOpen = openKind === k
            return (
              <div key={k}>
                <div
                  style={{
                    display: 'flex', alignItems: 'center', gap: 7,
                    height: 22, padding: '0 10px 0 20px', fontSize: 12,
                    color: 'var(--text, #334155)', cursor: 'pointer',
                  }}
                  onClick={() => setOpenKind(isOpen ? null : k)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    // ⛔ 不要冒泡到 Section
                    e.stopPropagation()
                    setNoteMenu({ x: e.clientX, y: e.clientY, kind: k })
                  }}
                  onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'var(--hover, #f8fafc)' }}
                  onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = 'transparent' }}
                >
                  <FileText size={13} style={{ color: meta.color, flex: 'none' }} />
                  <span>{meta.label}</span>
                  <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text-faint, #cbd5e1)' }}>{list.length}</span>
                </div>
                {isOpen && list.length > 0 && (
                  <div style={{ paddingBottom: 4 }}>
                    {list.map((n) => (
                      <div
                        key={n.id}
                                        style={{
                          display: 'flex', alignItems: 'center',
                          height: 22, padding: '0 10px 0 34px', fontSize: 11.5,
                          color: 'var(--text-sub, #475569)', cursor: 'pointer',
                          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}
                        title={n.title}
                        onClick={() => onOpenNote?.(n)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          setNoteMenu({
                            x: e.clientX,
                            y: e.clientY,
                            kind: n.kind,
                            note: { ref: n.ref, title: n.title || '' },
                          })
                        }}
                        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'var(--hover, #f8fafc)' }}
                        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = 'transparent' }}
                      >
                        <FileText size={12} style={{ marginRight: 6, flex: 'none', color: 'var(--text-faint, #94a3b8)' }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{n.title || `节点 #${n.node_id}`}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
          </div>
        </Section>

        {/* ── 仿写（默认折叠）：像 VS Code 那样新建文件，名字自己起、后缀决定语言 ── */}
        <Section
          title="仿写"
          defaultOpen={false}
          onContextMenu={(e) => {
            e.preventDefault()
            setImitMenu({ x: e.clientX, y: e.clientY })
          }}
        >
          <div style={{ padding: '6px 10px 10px', height: '100%', minHeight: 72 }}>
            {newImitation === null ? (
              <div style={{ fontSize: 10.5, color: 'var(--text-faint, #cbd5e1)', lineHeight: 1.9 }}>
                {imits.length ? '' : '右键新建文件'}
              </div>
            ) : (
              <input
                autoFocus
                value={newImitation}
                onChange={(e) => setNewImitation(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setNewImitation(null)
                  if (e.key !== 'Enter') return
                  const name = newImitation.trim()
                  if (!name) return
                  const vid = selectedVid
                  if (vid == null) return
                  setNewImitation(null)
                  // ★ 已存在同名就打开它，⛔ 不要又建一份（后端会给新编号，用户会困惑）
                  const same = imits.find(
                    (x) => x.name.toLowerCase() === name.toLowerCase(),
                  )
                  if (same) {
                    ribbonActions().openImitation?.(same)
                    return
                  }
                  void (async () => {
                    try {
                      const meta = await personalApi.createImitation(projectRef, vid, name)
                      setImits((prev) => [...prev, meta])
                      ribbonActions().openImitation?.(meta)
                    } catch (e) {
                      setImitErr(String((e as Error)?.message || e))
                    }
                  })()
                }}
                onBlur={() => setNewImitation(null)}
                placeholder="文件名，如 main.go"
                style={{
                  width: '100%', boxSizing: 'border-box', padding: '3px 6px',
                  border: '1px solid var(--accent, #93c5fd)', borderRadius: 5,
                  fontSize: 11, outline: 'none',
                }}
              />
            )}
            {selectedVid == null && (
              <div style={{ marginTop: 6, fontSize: 10.5, color: 'var(--text-faint, #cbd5e1)' }}>
                先在图谱里选一个节点
              </div>
            )}
            {imits.map((it) =>
              renaming && renaming.no === it.no ? (
                <input
                  key={it.no}
                  autoFocus
                  value={renaming.value}
                  onChange={(e) => setRenaming({ no: it.no, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setRenaming(null)
                      return
                    }
                    if (e.key !== 'Enter') return
                    const name = renaming.value.trim()
                    setRenaming(null)
                    if (!name || name === it.name) return
                    void (async () => {
                      try {
                        const meta = await personalApi.renameImitation(projectRef, it.node_vid, it.ref, name)
                        setImits((prev) => prev.map((x) => (x.ref === it.ref ? meta : x)))
                        ribbonActions().imitationRenamed?.(meta.ref, meta.name, meta.lang)
                        setImitErr('')
                      } catch (e) {
                        setImitErr(String((e as Error)?.message || e))
                      }
                    })()
                  }}
                  onBlur={() => setRenaming(null)}
                  style={{
                    width: 'calc(100% - 16px)', boxSizing: 'border-box', margin: '2px 8px',
                    padding: '2px 6px',
                    border: '1px solid var(--accent, #93c5fd)', borderRadius: 5,
                    fontSize: 11.5, outline: 'none',
                  }}
                />
              ) : (
                <button
                  key={it.no}
                  type="button"
                  className="code-tree-row"
                  title={`${it.name}${it.lang ? `  (${it.lang})` : ''}`}
                  style={{ paddingLeft: 8 }}
                  onClick={() => ribbonActions().openImitation?.(it)}
                  onContextMenu={(e) => {
                    // ⛔ 不要冒泡到 Section —— 否则会同时弹出「新建文件」菜单
                    e.preventDefault()
                    e.stopPropagation()
                    setImitMenu({ x: e.clientX, y: e.clientY, target: it })
                  }}
                >
                  <span style={{ flex: 'none', width: 12 }} />
                  <span
                    style={{
                      flex: 'none', display: 'inline-flex',
                      color: LANG_DOT[(it.name.split('.').pop() || '').toLowerCase()] || 'var(--text-faint, #93a2b8)',
                    }}
                  >
                    <FileCode2 size={13} />
                  </span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {it.name}
                  </span>
                </button>
              ),
            )}
            {imitErr && (
              <div style={{ padding: '4px 12px', fontSize: 10.5, color: 'var(--err, #dc2626)' }}>
                {imitErr}
              </div>
            )}
          </div>
        </Section>


        {/* ── 白板（默认折叠）：像笔记一样按当前节点列出，点击进入右栏 tab ── */}
        <Section title="白板" count={`${boards.length} 块`} defaultOpen={false}
          onContextMenu={(e) => {
            e.preventDefault()
            setBoardMenu({ x: e.clientX, y: e.clientY })
          }}
        >
          <div style={{ height: '100%', overflowY: 'auto', minHeight: 0 }}>
            {boardErr && (
              <div style={{ padding: '4px 12px 8px 20px', fontSize: 10.5, color: 'var(--err, #dc2626)' }}>
                {boardErr}
              </div>
            )}
              {boards.length === 0 ? (
                <div style={{ padding: '4px 12px 8px 20px', fontSize: 10.5, color: 'var(--text-faint, #cbd5e1)' }}>
                  {selectedVid == null ? '先在图谱里选一个节点' : '这个节点还没有白板'}
                </div>
              ) : boards.map((b) =>
                renamingBoard && renamingBoard.id === b.id ? (
                  <input
                    key={b.id}
                    autoFocus
                    value={renamingBoard.value}
                    onChange={(e) => setRenamingBoard({ id: b.id, value: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setRenamingBoard(null)
                        return
                      }
                      if (e.key !== 'Enter') return
                      const name = renamingBoard.value.trim()
                      setRenamingBoard(null)
                      if (!name || name === b.name) return
                      void (async () => {
                        try {
                          await personalApi.renameBoard(projectRef, b.vid, b.id, name)
                          setBoards((prev) => prev.map((x) => (x.id === b.id ? { ...x, name } : x)))
                          ribbonActions().boardRenamed?.(b.id, name)
                          setBoardErr('')
                        } catch (e) {
                          setBoardErr(String((e as Error)?.message || e))
                        }
                      })()
                    }}
                    onBlur={() => setRenamingBoard(null)}
                    style={{
                      width: 'calc(100% - 16px)', boxSizing: 'border-box', margin: '2px 8px',
                      padding: '2px 6px', border: '1px solid var(--accent, #93c5fd)',
                      borderRadius: 5, fontSize: 11.5, outline: 'none',
                    }}
                  />
                ) : (
                  <button
                    key={b.id}
                    type="button"
                    title={b.qname || b.name || b.id}
                    onClick={() => ribbonActions().openBoard?.({
                      boardId: b.id,
                      nodeId: b.vid,
                      title: b.name || '白板',
                    })}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setBoardMenu({ x: e.clientX, y: e.clientY, target: b })
                    }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 7,
                      width: '100%', height: 24, padding: '0 10px 0 20px',
                      border: 0, background: 'transparent', cursor: 'pointer',
                      fontSize: 11.5, color: 'var(--text-sub, #475569)', textAlign: 'left',
                    }}
                  >
                    <LayoutDashboard size={13} style={{ flex: 'none', color: 'var(--text-faint, #94a3b8)' }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {b.name || '白板'}
                    </span>
                  </button>
                ),
              )}
          </div>
        </Section>


        {/* ★ 仿写区右键菜单（VS Code 风格：右键 → 新建文件） */}
        {imitMenu && (
          <div
            style={{
              position: 'fixed', left: imitMenu.x, top: imitMenu.y, zIndex: 1000,
              background: '#fff', color: '#1f2937', border: '1px solid #d1d5db',
              borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.2)',
              padding: '4px 0', minWidth: 160, fontSize: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {!imitMenu.target && (
              <div
                onClick={() => {
                  setImitMenu(null)
                  setNewImitation('')
                }}
                style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = '#eff6ff'
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent'
                }}
              >
                新建文件
              </div>
            )}
            {imitMenu.target && (
              <>
                <div
                  onClick={() => {
                    const t = imitMenu.target!
                    setImitMenu(null)
                    setRenaming({ no: t.no, value: t.name })
                  }}
                  style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = '#eff6ff'
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent'
                  }}
                >
                  重命名
                </div>
                <div
                  onClick={() => {
                    const t = imitMenu.target!
                    setImitMenu(null)
                    void (async () => {
                      try {
                        await personalApi.deleteImitation(projectRef, t.node_vid, t.ref)
                        setImits((prev) => prev.filter((x) => x.ref !== t.ref))
                        ribbonActions().imitationDeleted?.(t.ref)
                        setImitErr('')
                      } catch (e) {
                        setImitErr(String((e as Error)?.message || e))
                      }
                    })()
                  }}
                  style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap', color: '#dc2626' }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = '#fef2f2'
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent'
                  }}
                >
                  删除
                </div>
              </>
            )}
          </div>
        )}

        {/* ★ 笔记分组右键菜单：给这一类新建一篇（和仿写一样先建空文件） */}
        {noteMenu && (
          <div
            style={{
              position: 'fixed', left: noteMenu.x, top: noteMenu.y, zIndex: 1000,
              background: '#fff', color: '#1f2937', border: '1px solid #d1d5db',
              borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.2)',
              padding: '4px 0', minWidth: 160, fontSize: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              onClick={() => {
                const k = noteMenu.kind
                const label = KIND_META[k]?.label || k
                setNoteMenu(null)
                setNoteErr('')
                // ★ 点击时现取一次，避免 props 比 ribbonBus 慢半拍。
                const vid = selectedVid ?? ribbonActions().currentNodeVid
                if (vid == null) {
                  setNoteErr('先在图谱里选一个节点（笔记要挂在节点下）')
                  return
                }
                // ★★ 和仿写同一套：先建空文件（后端分配编号 + 落盘 + 写索引），
                //   再打开编辑页写内容。⛔ 不再「先跳页、保存时才建」。
                void (async () => {
                  try {
                    // ★ 新建时标题 = 「类型 + 序号」（小结1 / 小结2…），
                    //   ⛔ 不再弹窗让用户确认名字；AI 起名挪到右键菜单。
                    //   序号取「同类型现有标题里的最大数字 + 1」，
                    //   ⛔ 不用 count+1（删过中间几篇会撞名）。
                    const re = new RegExp(`^${label}(\\d+)$`)
                    const maxNo = (notesQ.data ?? []).reduce((mx, it) => {
                      const hit = String(it.title || '').match(re)
                      return hit ? Math.max(mx, Number(hit[1])) : mx
                    }, 0)
                    const autoName = `${label}${maxNo + 1}`
                    const r = await personalApi.createNote(projectRef, {
                      node_vid: vid,
                      kind: k,
                      title: autoName,
                      body: '',
                    } as never)
                    const ref = String(
                      (r as { note?: { ref?: string } })?.note?.ref || '',
                    )
                    if (!ref) return
                    // ★ 和仿写一样：新建后立刻进列表（⛔ 等下次手动刷新才出现）
                    notesQ.refetch()
                    // ★ 在右栏 tab 里打开（和仿写一致，⛔ 不跳独立页面）
                    const open = ribbonActions().openNote
                    if (open) {
                      open({ ref, nodeId: vid, title: autoName })
                    } else {
                      nav(
                        `/p/${encodeURIComponent(projectRef)}/notes/${encodeURIComponent(ref)}/edit` +
                          `?from=${encodeURIComponent(loc.pathname)}`,
                      )
                    }
                  } catch (e) {
                    setNoteErr(String((e as Error)?.message || e))
                  }
                })()
              }}
              style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = '#eff6ff'
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent'
              }}
            >
              {noteMenu.note ? '自动取名' : `新建${KIND_META[noteMenu.kind]?.label || noteMenu.kind}`}
            </div>
            {noteMenu.note && (
              <div
                onClick={() => {
                  const t = noteMenu.note!
                  setNoteMenu(null)
                  void (async () => {
                    try {
                      // ★ 列表接口不带正文 ⇒ 先读一次，再让 AI 起名
                      const d = await personalApi.note(projectRef, t.ref, t.node_id ?? 0)
                      const body = String((d as { body?: string })?.body || '')
                      if (!body.trim()) {
                        setNoteErr('正文为空，没法起名')
                        return
                      }
                      const r = await personalApi.aiTitle(projectRef, {
                        body,
                        kind: noteMenu.kind,
                      })
                      const title = String(r?.title || '').trim()
                      if (!title) return
                      const saved = await personalApi.updateNote(projectRef, t.ref, { title }, t.node_id ?? 0)
                      // ★★ 就地更新列表那一条（⛔ 不整体重拉）
                      const meta = (saved as { note?: typeof t })?.note
                      qc.setQueriesData<typeof notesQ.data>(
                        { queryKey: ['notes'] },
                        (list) =>
                          Array.isArray(list)
                            ? list.map((n) =>
                                n.ref === t.ref ? { ...n, ...(meta || { title }) } : n,
                              )
                            : list,
                      )
                    } catch (e) {
                      setNoteErr(String((e as Error)?.message || e))
                    }
                  })()
                }}
                style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = '#eff6ff'
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent'
                }}
              >
                自动取名
              </div>
            )}
            {noteMenu.note && (
              <div
                onClick={() => {
                  const t = noteMenu.note!
                  setNoteMenu(null)
                  if (!window.confirm(`删除「${t.title || '（无标题）'}」？可从回收站恢复。`)) return
                  void (async () => {
                    try {
                      await personalApi.deleteNote(projectRef, t.ref, t.node_id ?? 0)
                      notesQ.refetch()
                    } catch (e) {
                      setNoteErr(String((e as Error)?.message || e))
                    }
                  })()
                }}
                style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap', color: '#dc2626' }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = '#fef2f2'
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent'
                }}
              >
                删除
              </div>
            )}
          </div>
        )}


        {/* ★ 白板分组右键菜单：右键折叠栏 → 新建白板 */}
        {boardMenu && (
          <div
            style={{
              position: 'fixed', left: boardMenu.x, top: boardMenu.y, zIndex: 1000,
              background: '#fff', color: '#1f2937', border: '1px solid #d1d5db',
              borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.2)',
              padding: '4px 0', minWidth: 160, fontSize: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {!boardMenu.target && (
              <div
                onClick={() => void createBoardFromMenu()}
                style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                onMouseEnter={(e) => { e.currentTarget.style.background = '#eff6ff' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              >
                新建白板
              </div>
            )}
            {boardMenu.target && (
              <>
                <div
                  onClick={() => {
                    const b = boardMenu.target!
                    setBoardMenu(null)
                    setRenamingBoard({ id: b.id, value: b.name || '白板' })
                  }}
                  style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = '#eff6ff' }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                >
                  重命名
                </div>
                <div
                  onClick={() => {
                    const b = boardMenu.target!
                    setBoardMenu(null)
                    if (!window.confirm(`删除「${b.name || '白板'}」？删除后不可恢复。`)) return
                    void (async () => {
                      try {
                        await personalApi.deleteBoard(projectRef, b.vid, b.id)
                        setBoards((prev) => prev.filter((x) => x.id !== b.id))
                        ribbonActions().closePaneTab?.(`board-${b.id}`)
                        setBoardErr('')
                      } catch (e) {
                        setBoardErr(String((e as Error)?.message || e))
                      }
                    })()
                  }}
                  style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap', color: '#dc2626' }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = '#fef2f2' }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                >
                  删除
                </div>
              </>
            )}
          </div>
        )}

    </div>
  )
}

function countFiles(items: FileTreeNode[]): number {
  let n = 0
  for (const it of items) {
    if (it.type === 'dir') n += countFiles(it.children ?? [])
    else n += 1
  }
  return n
}

/** ★ 文件图标颜色（按后缀，和右侧 tab 的色点同一口径） */
const LANG_DOT: Record<string, string> = {
  py: '#3b82f6', ts: '#3178c6', tsx: '#3178c6', js: '#eab308', jsx: '#eab308',
  go: '#00add8', rs: '#dea584', java: '#b07219', c: '#555555', h: '#555555',
  cpp: '#f34b7d', cc: '#f34b7d', md: '#519aba', json: '#cbcb41',
  yml: '#cb171e', yaml: '#cb171e', html: '#e34c26', css: '#563d7c',
  sql: '#e38c00', sh: '#89e051',
}
