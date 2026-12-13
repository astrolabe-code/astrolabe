import { useEffect, useState } from 'react'
import { PenLine } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import type { Project } from '../../../shared/contract'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export default function QuickNote({ open, onOpenChange }: Props) {
  const nav = useNavigate()
  const [projects, setProjects] = useState<Project[]>([])
  const [ref, setRef] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    invoke('projects.list')
      .then((list) => {
        setProjects(list)
        setRef((cur) => cur || list[0]?.ref || '')
      })
      .catch((e) => setError(String(e)))
  }, [open])

  // 快捷键 n：不在输入框里时直接打开「写一笔」
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (open) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
      if (e.key.toLowerCase() === 'n') onOpenChange(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onOpenChange])

  const save = async () => {
    if (!ref || !text.trim()) return
    try {
      const n = await invoke('notes.save', ref, '', text.trim(), '写一笔', 0)
      setText('')
      onOpenChange(false)
      nav(`/p/${ref}/notes/${n.ref}`, { state: { title: '写一笔' } })
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <>
      <button type="button" className="quick-note-fab" onClick={() => onOpenChange(true)}>
        <PenLine size={14} /> 写一笔
      </button>

      {open && (
        <div className="modal-mask" onClick={() => onOpenChange(false)}>
          <div className="modal-card quick-note-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">顺手写一笔</div>
            {projects.length === 0 ? (
              <div className="faint">先在首页导入一个源码目录，才能写笔记。</div>
            ) : (
              <>
                <select className="quick-note-select" value={ref} onChange={(e) => setRef(e.target.value)}>
                  {projects.map((p) => (
                    <option key={p.ref} value={p.ref}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <textarea
                  className="quick-note-text"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void save()
                    }
                  }}
                  placeholder="随手记下来…"
                  rows={6}
                  autoFocus
                />
              </>
            )}
            {error && <div className="pane-error">{error}</div>}
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => onOpenChange(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!ref || !text.trim()}
                onClick={() => void save()}
              >
                保存并打开
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
