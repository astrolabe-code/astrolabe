import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { invoke } from '../api'
import NodeListView from '../components/NodeListView'
import NodePanel from '../components/NodePanel'
import WritingProgress from '../components/WritingProgress'
import NoteView from '../components/NoteView'
import BoardListView from '../components/BoardListView'
import BoardView from '../components/BoardView'
import CodePane from '../components/CodePane'
import ImitationPanel from '../components/ImitationPanel'
import type { Project } from '../../../shared/contract'

type Tab = 'code' | 'notes' | 'content' | 'imitation'
type Selection = { vid: number; label: string }

const TABS: { key: Tab; label: string }[] = [
  { key: 'code', label: '代码' },
  { key: 'notes', label: '笔记' },
  { key: 'content', label: '内容' },
  { key: 'imitation', label: '仿写' },
]

function nodeKey(ref: string) {
  return `astrolabe.node.${ref}`
}

function readSelection(ref: string): Selection {
  try {
    const raw = localStorage.getItem(nodeKey(ref))
    if (!raw) return { vid: 0, label: '' }
    const v = JSON.parse(raw)
    return { vid: Number(v.vid) || 0, label: String(v.label || '') }
  } catch {
    return { vid: 0, label: '' }
  }
}

export default function ProjectPage() {
  const { ref = '' } = useParams()
  const loc = useLocation()
  const nav = useNavigate()
  const noteRef = loc.pathname.match(/\/notes\/([^/]+)$/)?.[1]
  const boardId = loc.pathname.match(/\/board\/([^/]+)$/)?.[1]
  const [tab, setTab] = useState<Tab>('notes')
  const [ribbon, setRibbon] = useState<'nodes' | 'think'>('nodes')
  const [project, setProject] = useState<Project | null>(null)
  const [selected, setSelected] = useState<Selection>(() => readSelection(ref))
  /** 代码页定位请求：节点列表「查看源码」时设置 */
  const [focus, setFocus] = useState<{ file: string; line: number; nonce: number } | null>(null)
  /** 写作进度的刷新计数（解析完成 / 写笔记后 +1） */
  const [progressKey, setProgressKey] = useState(0)

  useEffect(() => {
    setSelected(readSelection(ref))
  }, [ref])

  // 深链 ?node=<vid>：命令面板跳过来时直接选中该节点并看笔记
  const [params] = useSearchParams()
  useEffect(() => {
    const vid = Number(params.get('node') || 0)
    if (!vid) return
    setSelected({ vid, label: '' })
    setTab('notes')
  }, [params])

  useEffect(() => {
    invoke('projects.list')
      .then((list) => setProject(list.find((p) => p.ref === ref) ?? null))
      .catch(() => {})
  }, [ref])

  // 单向同步：URL 打开了笔记 / 白板 ⇒ 视图自动回到「内容」
  useEffect(() => {
    if (noteRef || boardId) setTab('content')
  }, [noteRef, boardId])

  const select = (vid: number, label: string) => {
    setSelected({ vid, label })
    try {
      localStorage.setItem(nodeKey(ref), JSON.stringify({ vid, label }))
    } catch {
      /* 隐私模式下不持久化也能用 */
    }
  }

  const openNote = (id: string, title: string) => {
    nav(`/p/${ref}/notes/${id}`, { state: { title: title || '笔记' } })
  }
  const openBoard = (id: string, name: string) => {
    nav(`/p/${ref}/board/${id}`, { state: { title: name || '白板' } })
  }

  return (
    <div className="project">
      <div className="project-head">
        <div className="project-head-left">
          <span className="project-name">{project?.name ?? ref}</span>
          <span className="faint project-node">
            {selected.label ? `当前节点：${selected.label}` : '未选节点'}
          </span>
        </div>
        <button
          type="button"
          className="btn ghost"
          onClick={() => nav(`/graph/${ref}`, { state: { title: '图谱' } })}
        >
          <Network size={13} /> 图谱
        </button>
      </div>

      <div className="project-body">
        <div className="ribbon-pane">
          <div className="pane-tabs">
            <button
              type="button"
              className={ribbon === 'nodes' ? 'active' : ''}
              onClick={() => setRibbon('nodes')}
            >
              节点
            </button>
            <button
              type="button"
              className={ribbon === 'think' ? 'active' : ''}
              onClick={() => setRibbon('think')}
            >
              白板
            </button>
          </div>
          {ribbon === 'nodes' ? (
            <NodeListView
              projectRef={ref}
              selectedVid={selected.vid}
              onSelect={select}
              onOpenSource={(n) => {
                if (!n.file) return
                setFocus({ file: n.file, line: n.line, nonce: Date.now() })
                setTab('code')
              }}
              onParsed={() => setProgressKey((k) => k + 1)}
            />
          ) : (
            <BoardListView projectRef={ref} nodeVid={selected.vid} onOpen={openBoard} />
          )}
          <WritingProgress projectRef={ref} version={progressKey} />
        </div>

        <div className="workspace">
          <div className="code-tabs">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                className={`code-tab${tab === t.key ? ' active' : ''}`}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="workspace-body">
            {tab === 'code' ? (
              <CodePane projectRef={ref} focus={focus} />
            ) : tab === 'notes' ? (
              <NodePanel projectRef={ref} nodeVid={selected.vid} onOpen={openNote} />
            ) : tab === 'imitation' ? (
              <ImitationPanel projectRef={ref} nodeVid={selected.vid} />
            ) : noteRef ? (
              <NoteView projectRef={ref} noteRef={noteRef} />
            ) : boardId ? (
              <BoardView projectRef={ref} boardId={boardId} />
            ) : (
              <div className="pane-empty" />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
