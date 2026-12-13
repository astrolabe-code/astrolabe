import { useEffect, useMemo, useState } from 'react'
import { Minus, NotebookPen, Plus, Save } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import { setTabTitle } from '../lib/tabTitle'
import BoardCanvas from './BoardCanvas'
import type { BoardCard, BoardEdge, BoardLayoutData, NoteItem } from '../../../shared/contract'

interface Props {
  projectRef: string
  boardId: string
}

const EMPTY: BoardLayoutData = { cards: [], edges: [], canvas: { w: 1600, h: 1000 } }

function normalize(raw: Partial<BoardLayoutData> | null | undefined): BoardLayoutData {
  const cards: BoardCard[] = (Array.isArray(raw?.cards) ? raw.cards : []).map((c, i) => ({
    id: String(c.id ?? `c${i}`),
    x: Number(c.x) || 0,
    y: Number(c.y) || 0,
    w: Number(c.w) || 200,
    h: Number(c.h) || 150,
    text: String(c.text ?? ''),
    noteRef: c.noteRef,
  }))
  const edges: BoardEdge[] = (Array.isArray(raw?.edges) ? raw.edges : []).map((e) => ({
    from: String(e.from),
    to: String(e.to),
    type: e.type === 'reference' ? 'reference' : 'parent',
  }))
  return { cards, edges, canvas: raw?.canvas ?? EMPTY.canvas }
}

export default function BoardView({ projectRef, boardId }: Props) {
  const nav = useNavigate()
  const [name, setName] = useState('')
  const [layout, setLayout] = useState<BoardLayoutData>(EMPTY)
  const [notes, setNotes] = useState<NoteItem[]>([])
  const [zoom, setZoom] = useState(1)
  const [dirty, setDirty] = useState(false)
  const [status, setStatus] = useState('')
  const [linkType, setLinkType] = useState<BoardEdge['type']>('parent')
  const [picker, setPicker] = useState(false)
  const [pickQ, setPickQ] = useState('')

  useEffect(() => {
    invoke('boards.get', projectRef, boardId)
      .then((doc) => {
        setName(doc.name)
        setLayout(normalize(doc.layout))
        setDirty(false)
        setStatus('')
      })
      .catch((e) => setStatus(String(e)))
  }, [projectRef, boardId])

  useEffect(() => {
    invoke('notes.list', projectRef)
      .then(setNotes)
      .catch(() => {})
  }, [projectRef])

  const update = (cards: BoardCard[], edges: BoardEdge[]) => {
    setLayout((l) => ({ ...l, cards, edges }))
    setDirty(true)
    setStatus('')
  }

  const addCard = () => {
    const i = layout.cards.length
    const card: BoardCard = {
      id: `c${Date.now()}`,
      x: 60 + i * 28,
      y: 60 + i * 28,
      w: 210,
      h: 170,
      text: '',
    }
    update([...layout.cards, card], layout.edges)
  }

  const save = async () => {
    try {
      await invoke('boards.save', projectRef, boardId, layout, name)
      setTabTitle(`/p/${projectRef}/board/${boardId}`, name || '白板')
      setDirty(false)
      setStatus('已保存')
    } catch (e) {
      setStatus(String(e))
    }
  }

  const openNote = (ref: string, title: string) => {
    nav(`/p/${projectRef}/notes/${ref}`, { state: { title: title || '笔记' } })
  }

  const picked = useMemo(() => {
    const k = pickQ.trim().toLowerCase()
    return notes.filter((n) => !k || (n.title || '').toLowerCase().includes(k))
  }, [notes, pickQ])

  /** 取笔记上板 / 从板上拿掉 */
  const toggleCard = (n: NoteItem) => {
    const existing = layout.cards.find((c) => c.noteRef === n.ref)
    if (existing) {
      update(
        layout.cards.filter((c) => c.id !== existing.id),
        layout.edges.filter((e) => e.from !== existing.id && e.to !== existing.id),
      )
      return
    }
    const i = layout.cards.length
    update(
      [
        ...layout.cards,
        {
          id: `c${Date.now()}`,
          x: 80 + (i % 4) * 240,
          y: 80 + Math.floor(i / 4) * 180,
          w: 210,
          h: 150,
          text: '',
          noteRef: n.ref,
        },
      ],
      layout.edges,
    )
  }

  return (
    <div className="pane board-pane">
      <div className="pane-bar">
        <input
          className="note-title"
          value={name}
          onChange={(e) => {
            setName(e.target.value)
            setDirty(true)
          }}
          placeholder="白板名字"
        />
        <button type="button" className="btn ghost" onClick={() => setPicker(true)}>
          <NotebookPen size={12} /> 取笔记
        </button>
        <button type="button" className="btn ghost" onClick={addCard}>
          加卡片
        </button>
        <div className="board-linkmode">
          <button
            type="button"
            className={linkType === 'parent' ? 'active' : ''}
            title="新连线＝深入（实线箭头）"
            onClick={() => setLinkType('parent')}
          >
            深入
          </button>
          <button
            type="button"
            className={linkType === 'reference' ? 'active' : ''}
            title="新连线＝参见（虚线）"
            onClick={() => setLinkType('reference')}
          >
            参见
          </button>
        </div>
        <div className="board-zoom">
          <button type="button" title="缩小" onClick={() => setZoom((z) => Math.max(0.4, z - 0.1))}>
            <Minus size={12} />
          </button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" title="放大" onClick={() => setZoom((z) => Math.min(2, z + 0.1))}>
            <Plus size={12} />
          </button>
        </div>
        <span className="faint">{status}</span>
        <button type="button" className="btn primary" disabled={!dirty} onClick={() => void save()}>
          <Save size={13} /> 保存布局
        </button>
      </div>

      <BoardCanvas
        cards={layout.cards}
        edges={layout.edges}
        canvas={layout.canvas}
        zoom={zoom}
        notes={notes}
        linkType={linkType}
        onChange={update}
        onOpenNote={openNote}
      />

      {picker && (
        <div className="modal-mask" onClick={() => setPicker(false)}>
          <div className="modal-card board-picker" onClick={(e) => e.stopPropagation()}>
            <div className="modal-title">取笔记上板</div>
            <input
              className="board-picker-input"
              value={pickQ}
              onChange={(e) => setPickQ(e.target.value)}
              placeholder="搜标题…"
              autoFocus
            />
            <div className="board-picker-list">
              {picked.length === 0 && <div className="faint board-picker-empty">没有匹配的笔记</div>}
              {picked.map((n) => {
                const on = layout.cards.some((c) => c.noteRef === n.ref)
                return (
                  <button
                    key={n.ref}
                    type="button"
                    className={`board-picker-item${on ? ' on' : ''}`}
                    onClick={() => toggleCard(n)}
                  >
                    <span className="board-picker-title">{n.title || '（无标题）'}</span>
                    <span className="board-picker-mark">{on ? '✓' : '＋'}</span>
                  </button>
                )
              })}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setPicker(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
