import { useEffect, useMemo, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { invoke } from '../api'
import { KIND_META, NOTE_KINDS } from '../lib/kindMeta'
import ConfirmDialog from './ConfirmDialog'
import type { NoteItem, NoteKind } from '../../../shared/contract'

interface Props {
  projectRef: string
  nodeVid: number
  onOpen: (ref: string, title: string) => void
}

export default function NoteSection({ projectRef, nodeVid, onOpen }: Props) {
  const [items, setItems] = useState<NoteItem[]>([])
  const [filter, setFilter] = useState<NoteKind | 'all'>('all')
  const [pending, setPending] = useState<NoteItem | null>(null)
  const [error, setError] = useState('')

  const load = async () => {
    try {
      setItems(await invoke('notes.list', projectRef, nodeVid || undefined))
      setError('')
    } catch (e) {
      setError(String(e))
    }
  }

  useEffect(() => {
    void load()
  }, [projectRef, nodeVid])

  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const it of items) m.set(it.kind, (m.get(it.kind) || 0) + 1)
    return m
  }, [items])

  const boxes = NOTE_KINDS.map((k) => ({
    kind: k,
    meta: KIND_META[k],
    list: items.filter((it) => it.kind === k),
  }))
  const visible = filter === 'all' ? boxes : boxes.filter((b) => b.kind === filter)

  const remove = async () => {
    if (!pending) return
    await invoke('notes.remove', projectRef, pending.ref)
    setPending(null)
    await load()
  }

  return (
    <div className="note-section">
      <div className="note-chips">
        <button
          type="button"
          className={`note-chip${filter === 'all' ? ' active' : ''}`}
          onClick={() => setFilter('all')}
        >
          全部 <span className="faint">{items.length}</span>
        </button>
        {NOTE_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className={`note-chip${filter === k ? ' active' : ''}`}
            style={{ color: KIND_META[k].color }}
            onClick={() => setFilter(filter === k ? 'all' : k)}
          >
            {KIND_META[k].label} <span className="faint">{counts.get(k) || 0}</span>
          </button>
        ))}
      </div>

      {error && <div className="pane-error">{error}</div>}

      <div className="note-boxes">
        {visible.map(({ kind, meta, list }) => {
          const Icon = meta.icon
          return (
            <section key={kind} className="note-box">
              <div className="note-box-head">
                <Icon size={12} style={{ color: meta.color }} />
                <span style={{ color: meta.color }}>{meta.label}</span>
                <span className="faint">{list.length}</span>
                <span className="faint note-box-hint">{meta.hint}</span>
              </div>
              {list.length === 0 ? (
                <div className="faint note-box-empty">还没有</div>
              ) : (
                list.map((it) => (
                  <div key={it.ref} className="note-card">
                    <button
                      type="button"
                      className="note-card-main"
                      onClick={() => onOpen(it.ref, it.title)}
                    >
                      <div className="note-card-title">{it.title || '（无标题）'}</div>
                      <div className="faint note-card-time">
                        {new Date(it.mtime * 1000).toLocaleString()}
                      </div>
                    </button>
                    <div className="note-card-actions">
                      <button type="button" className="link-btn" onClick={() => setPending(it)}>
                        <Trash2 size={11} /> 删除
                      </button>
                    </div>
                  </div>
                ))
              )}
            </section>
          )
        })}
      </div>

      <ConfirmDialog
        open={!!pending}
        title="删除笔记"
        message={`删除「${pending?.title || '（无标题）'}」？删除后不可恢复。`}
        onConfirm={() => void remove()}
        onCancel={() => setPending(null)}
      />
    </div>
  )
}
