import { lazy, Suspense, useEffect, useState } from 'react'
import { BookOpen, Pencil } from 'lucide-react'
import { invoke } from '../api'
import { autoTitle } from '../lib/autoTitle'
import { KIND_META, NOTE_KINDS, kindMeta } from '../lib/kindMeta'
import { setTabTitle } from '../lib/tabTitle'
import type { NoteKind } from '../../../shared/contract'

const RichEditor = lazy(() => import('./RichEditor'))

interface Props {
  projectRef: string
  noteRef: string
}

export default function NoteView({ projectRef, noteRef }: Props) {
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<NoteKind>('flash')
  const [initial, setInitial] = useState('')
  const [body, setBody] = useState('')
  const [mode, setMode] = useState<'read' | 'edit'>('read')
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState('')
  const [ready, setReady] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [nameInput, setNameInput] = useState('')

  useEffect(() => {
    setReady(false)
    invoke('notes.get', projectRef, noteRef)
      .then((doc) => {
        setTitle(doc.meta.title || '')
        setKind((doc.meta.kind as NoteKind) || 'flash')
        setInitial(doc.body)
        setBody(doc.body)
        setMode('read')
        setDirty(false)
        setStatus('')
        setReady(true)
      })
      .catch((e) => setStatus(String(e)))
  }, [projectRef, noteRef])

  const change = (md: string) => {
    setBody(md)
    setDirty(md !== initial)
    setStatus('')
  }

  const openConfirm = () => {
    if (!body.trim()) {
      setStatus('正文不能为空')
      return
    }
    setNameInput(title || autoTitle(body))
    setConfirm(true)
  }

  const save = async () => {
    try {
      const n = await invoke('notes.save', projectRef, noteRef, body, nameInput.trim(), undefined, kind)
      setTitle(n.title)
      setTabTitle(`/p/${projectRef}/notes/${noteRef}`, n.title)
      setInitial(body)
      setDirty(false)
      setConfirm(false)
      setStatus('已保存')
    } catch (e) {
      setStatus(String(e))
    }
  }

  const km = kindMeta(kind)
  const chars = body.replace(/\s/g, '').length

  return (
    <div className="pane note-pane">
      <div className="pane-bar">
        {mode === 'edit' ? (
          <input
            className="note-title"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value)
              setDirty(true)
            }}
            placeholder="留空就按正文自动取名"
            maxLength={60}
          />
        ) : (
          <span className="note-title-text">{title || '（无标题）'}</span>
        )}
        <span className="note-kind-badge" style={{ color: km.color, borderColor: km.color }}>
          {km.label}
        </span>
        <span className="faint">{status}</span>
        <button
          type="button"
          className="btn ghost"
          onClick={() => setMode(mode === 'read' ? 'edit' : 'read')}
        >
          {mode === 'read' ? (
            <>
              <Pencil size={13} /> 编辑
            </>
          ) : (
            <>
              <BookOpen size={13} /> 阅读
            </>
          )}
        </button>
        <button type="button" className="btn primary" disabled={!dirty} onClick={openConfirm}>
          保存
        </button>
      </div>

      {ready && (
        <Suspense fallback={<div className="pane-loading faint">正在加载编辑器…</div>}>
          <RichEditor
            key={noteRef}
            initialMarkdown={initial}
            editable={mode === 'edit'}
            onChange={change}
          />
        </Suspense>
      )}

      {mode === 'edit' && (
        <div className="note-footer">
          <div className="note-kinds">
            {NOTE_KINDS.map((k) => {
              const m = KIND_META[k]
              const Icon = m.icon
              return (
                <button
                  key={k}
                  type="button"
                  className={`note-kind-option${kind === k ? ' active' : ''}`}
                  style={kind === k ? { color: m.color, borderColor: m.color } : undefined}
                  title={m.hint}
                  onClick={() => {
                    setKind(k)
                    setDirty(true)
                  }}
                >
                  <Icon size={12} /> {m.label}
                </button>
              )
            })}
          </div>
          <span className="faint note-chars">{chars} 字</span>
        </div>
      )}

      {confirm && (
        <div className="modal-mask" onClick={() => setConfirm(false)}>
          <div className="modal-card note-save-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">保存这篇笔记</div>
            <div className="faint note-save-preview">自动取名：{autoTitle(body) || '（正文为空）'}</div>
            <input
              className="note-save-input"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
              }}
              placeholder="名字"
              maxLength={60}
              autoFocus
            />
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setConfirm(false)}>
                再改改
              </button>
              <button type="button" className="btn primary" onClick={() => void save()}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
