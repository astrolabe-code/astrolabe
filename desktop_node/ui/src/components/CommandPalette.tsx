import { useEffect, useRef, useState } from 'react'
import { FileCode2, NotebookPen } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import type { SearchNodeHit, SearchNoteHit, SearchResult } from '../../../shared/contract'

type Row = { type: 'note'; hit: SearchNoteHit } | { type: 'node'; hit: SearchNodeHit }

/** Ctrl/⌘ + K：跨项目搜笔记（标题/正文）与节点 */
export default function CommandPalette() {
  const nav = useNavigate()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [res, setRes] = useState<SearchResult | null>(null)
  const [active, setActive] = useState(0)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((v) => !v)
        return
      }
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!open) {
      setQ('')
      setRes(null)
      setActive(0)
      return
    }
    inputRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (!open) return
    const term = q.trim()
    if (!term) {
      setRes(null)
      setActive(0)
      return
    }
    setBusy(true)
    const t = window.setTimeout(async () => {
      try {
        setRes(await invoke('search', term))
      } catch {
        setRes(null)
      } finally {
        setBusy(false)
      }
    }, 150)
    return () => window.clearTimeout(t)
  }, [q, open])

  const rows: Row[] = [
    ...(res?.notes ?? []).map((hit) => ({ type: 'note' as const, hit })),
    ...(res?.nodes ?? []).map((hit) => ({ type: 'node' as const, hit })),
  ]

  const openRow = (row: Row) => {
    setOpen(false)
    if (row.type === 'note') {
      nav(`/p/${row.hit.projectRef}/notes/${row.hit.ref}`, { state: { title: row.hit.title } })
    } else {
      nav(`/p/${row.hit.projectRef}?node=${row.hit.vid}`, { state: { title: row.hit.projectName } })
    }
  }

  if (!open) return null

  return (
    <div className="modal-mask cmd-mask" onClick={() => setOpen(false)}>
      <div className="cmd-card" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="cmd-input"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setActive((i) => Math.min(i + 1, Math.max(rows.length - 1, 0)))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setActive((i) => Math.max(i - 1, 0))
            } else if (e.key === 'Enter' && rows[active]) {
              openRow(rows[active])
            }
          }}
          placeholder="搜笔记标题/正文，或节点名…"
        />
        <div className="cmd-results">
          {busy && <div className="faint cmd-hint">搜索中…</div>}
          {!busy && !!q.trim() && rows.length === 0 && (
            <div className="faint cmd-hint">没找到。换个词试试 —— 搜的是笔记标题/正文和节点名。</div>
          )}
          {!q.trim() && <div className="faint cmd-hint">输入关键词开始搜索</div>}
          {rows.map((row, i) => (
            <button
              key={row.type + (row.type === 'note' ? row.hit.ref : String(row.hit.vid))}
              type="button"
              className={`cmd-row${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => openRow(row)}
            >
              {row.type === 'note' ? (
                <NotebookPen size={13} strokeWidth={1.6} />
              ) : (
                <FileCode2 size={13} strokeWidth={1.6} />
              )}
              <span className="cmd-row-main">
                {row.type === 'note' ? row.hit.title || '（无标题）' : row.hit.qname || row.hit.name}
              </span>
              <span className="faint cmd-row-meta">{row.hit.projectName}</span>
            </button>
          ))}
        </div>
        <div className="faint cmd-footer">↑↓ 选择 · Enter 打开 · Esc 关闭</div>
      </div>
    </div>
  )
}
