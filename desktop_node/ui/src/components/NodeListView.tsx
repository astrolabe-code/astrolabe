import { useEffect, useMemo, useState } from 'react'
import { FileCode2, Network, RefreshCw, Search } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import { nodeKindMeta } from '../lib/kindMeta'
import type { GraphNode } from '../../../shared/contract'

const PAGE = 100

interface Props {
  projectRef: string
  selectedVid: number
  onSelect: (vid: number, label: string) => void
  onOpenSource: (node: GraphNode) => void
  /** 解析完成时通知外层刷新统计 */
  onParsed?: () => void
}

export default function NodeListView({
  projectRef,
  selectedVid,
  onSelect,
  onOpenSource,
  onParsed,
}: Props) {
  const nav = useNavigate()
  const [nodes, setNodes] = useState<GraphNode[]>([])
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('all')
  const [limit, setLimit] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState('')

  const load = async () => {
    try {
      setNodes(await invoke('graph.nodes', projectRef))
    } catch {
      setNodes([])
    }
  }

  useEffect(() => {
    void load()
  }, [projectRef])

  const parse = async () => {
    setBusy(true)
    setReport('正在解析…')
    try {
      const r = await invoke('project.parse', projectRef)
      setReport(`${r.files} 个文件 · ${r.nodes} 个节点 · ${r.edges} 条边`)
      await load()
      onParsed?.()
    } catch (e) {
      setReport(String(e))
    } finally {
      setBusy(false)
    }
  }

  const kinds = useMemo(() => [...new Set(nodes.map((n) => n.kind))], [nodes])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return nodes.filter(
      (n) =>
        (!q || n.name.toLowerCase().includes(q) || n.qname.toLowerCase().includes(q)) &&
        (kind === 'all' || n.kind === kind),
    )
  }, [nodes, query, kind])

  const visible = filtered.slice(0, limit)

  useEffect(() => {
    setLimit(PAGE)
  }, [query, kind])

  return (
    <div className="pane list-pane node-tree">
      <div className="pane-bar">
        <span>节点</span>
        <span className="faint">{nodes.length} 个</span>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => void parse()}>
          <RefreshCw size={12} /> {busy ? '解析中…' : '解析项目'}
        </button>
      </div>

      <div className="node-filters">
        <Search size={12} className="node-filters-icon" />
        <input
          className="node-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索函数 / 类 / 文件"
        />
        <select className="node-kind-select" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="all">全部类型</option>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {nodeKindMeta(k).label}
            </option>
          ))}
        </select>
      </div>

      {report && <div className="faint node-report">{report}</div>}

      <div className="node-list">
        {visible.map((n) => {
          const km = nodeKindMeta(n.kind)
          return (
            <div key={n.vid} className={`node-item${n.vid === selectedVid ? ' active' : ''}`}>
              <button
                type="button"
                className="node-item-main"
                title={n.file ? `${n.file}:${n.line}` : n.qname}
                onClick={() => onSelect(n.vid, n.qname)}
              >
                <span className="node-item-name">{n.qname}</span>
                <span className="node-badge" style={{ color: km.color, borderColor: km.color }}>
                  {km.label}
                </span>
              </button>
              <span className="node-item-actions">
                <button
                  type="button"
                  title="在图谱中查看"
                  onClick={() => nav(`/graph/${projectRef}?node=${n.vid}`)}
                >
                  <Network size={11} />
                </button>
                <button type="button" title="查看源码" onClick={() => onOpenSource(n)}>
                  <FileCode2 size={11} />
                </button>
              </span>
            </div>
          )
        })}

        {filtered.length === 0 && (
          <div className="faint node-hint">
            {nodes.length === 0 ? '还没有节点，点「解析项目」扫描源码目录' : '没有匹配的节点，换个关键词试试'}
          </div>
        )}

        {filtered.length > visible.length && (
          <button type="button" className="node-more" onClick={() => setLimit((l) => l + PAGE)}>
            加载更多（已显示 {visible.length} / {filtered.length}）
          </button>
        )}
      </div>
    </div>
  )
}
