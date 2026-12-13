import { useEffect, useMemo, useState } from 'react'
import { Plus, Trash2, X } from 'lucide-react'
import { invoke } from '../api'
import ConfirmDialog from './ConfirmDialog'
import type { CurateEdge, CurateLogItem, GraphNode } from '../../../shared/contract'

interface Props {
  projectRef: string
  onChanged: () => void
  onClose: () => void
}

type Tab = 'edit' | 'add' | 'log'

const EDGE_TYPES = ['call', 'include', 'contains', 'type']

const ACTION_LABEL: Record<string, string> = {
  add_node: '加节点',
  update_node: '改节点',
  remove_node: '删节点',
  add_edge: '加边',
  update_edge: '改边',
  remove_edge: '删边',
}

export default function CuratePanel({ projectRef, onChanged, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('edit')
  const [reason, setReason] = useState('')
  const [nodes, setNodes] = useState<GraphNode[]>([])
  const [q, setQ] = useState('')
  const [vid, setVid] = useState(0)
  const [edges, setEdges] = useState<{ out: CurateEdge[]; in: CurateEdge[] }>({ out: [], in: [] })
  const [patch, setPatch] = useState({ name: '', kind: '', file: '', line: 0 })
  const [newNode, setNewNode] = useState({ name: '', kind: 'function', file: '', line: 0 })
  const [linkTo, setLinkTo] = useState('')
  const [linkType, setLinkType] = useState('call')
  const [log, setLog] = useState<CurateLogItem[]>([])
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<GraphNode | null>(null)

  const load = async () => {
    try {
      const ns = await invoke('graph.nodes', projectRef)
      setNodes(ns)
      setVid((cur) => (ns.some((n) => n.vid === cur) ? cur : ns[0]?.vid ?? 0))
    } catch (e) {
      setErr(String(e))
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectRef])

  useEffect(() => {
    if (!vid) {
      setEdges({ out: [], in: [] })
      return
    }
    invoke('curate.edgesOf', projectRef, vid)
      .then(setEdges)
      .catch(() => setEdges({ out: [], in: [] }))
  }, [projectRef, vid])

  const current = useMemo(() => nodes.find((n) => n.vid === vid) ?? null, [nodes, vid])

  useEffect(() => {
    if (!current) return
    setPatch({ name: current.name, kind: current.kind, file: current.file, line: current.line })
  }, [current])

  useEffect(() => {
    if (tab !== 'log') return
    invoke('curate.manual', projectRef)
      .then((m) => setLog(m.log))
      .catch(() => setLog([]))
  }, [tab, projectRef, nodes])

  const needReason = () => {
    if (!reason.trim()) {
      setErr('先填改图理由 —— 会记进审计记录')
      return false
    }
    setErr('')
    return true
  }

  const saveNode = async () => {
    if (!needReason() || !vid) return
    setBusy(true)
    try {
      const r = await invoke('curate.updateNode', projectRef, vid, patch, reason.trim())
      setVid(r.vid)
      await load()
      onChanged()
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  const doRemoveNode = async () => {
    if (!pending || !needReason()) return
    try {
      await invoke('curate.removeNode', projectRef, pending.vid, reason.trim())
      setPending(null)
      await load()
      onChanged()
    } catch (e) {
      setErr(String(e))
    }
  }

  const addEdge = async () => {
    if (!needReason() || !vid || !linkTo) return
    setBusy(true)
    try {
      await invoke('curate.addEdge', projectRef, vid, Number(linkTo), linkType, reason.trim())
      setEdges(await invoke('curate.edgesOf', projectRef, vid))
      onChanged()
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  const delEdge = async (id: number) => {
    if (!needReason()) return
    try {
      await invoke('curate.removeEdge', projectRef, id, reason.trim())
      setEdges(await invoke('curate.edgesOf', projectRef, vid))
      onChanged()
    } catch (e) {
      setErr(String(e))
    }
  }

  const addNode = async () => {
    if (!needReason()) return
    if (!newNode.name.trim()) {
      setErr('节点名不能为空')
      return
    }
    setBusy(true)
    try {
      const r = await invoke(
        'curate.addNode',
        projectRef,
        { ...newNode, name: newNode.name.trim() },
        reason.trim(),
      )
      setVid(r.vid)
      setNewNode({ name: '', kind: 'function', file: '', line: 0 })
      setTab('edit')
      await load()
      onChanged()
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase()
    if (!k) return nodes
    return nodes.filter((n) => n.name.toLowerCase().includes(k) || n.qname.toLowerCase().includes(k))
  }, [nodes, q])

  const edgeRow = (e: CurateEdge, dir: 'out' | 'in') => {
    const peer = dir === 'out' ? e.dst : e.src
    return (
      <div key={e.id} className="curate-edge">
        <span className="curate-edge-type">{e.type}</span>
        <span className="curate-edge-name">{e.name || peer}</span>
        {e.origin === 'manual' && <span className="curate-manual">人补</span>}
        <button type="button" title="删除这条边" onClick={() => void delEdge(e.id)}>
          <X size={11} />
        </button>
      </div>
    )
  }

  return (
    <div className="curate-panel">
      <div className="curate-head">
        <span>改图</span>
        <span className="faint curate-sub">解析不是万能的，手补的会保留</span>
        <button type="button" className="curate-close" onClick={onClose} title="关闭">
          <X size={14} />
        </button>
      </div>

      <div className="curate-reason">
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="为什么要改？（必填，会记进审计）"
        />
      </div>

      <div className="curate-tabs">
        <button type="button" className={tab === 'edit' ? 'active' : ''} onClick={() => setTab('edit')}>
          编辑
        </button>
        <button type="button" className={tab === 'add' ? 'active' : ''} onClick={() => setTab('add')}>
          加节点
        </button>
        <button type="button" className={tab === 'log' ? 'active' : ''} onClick={() => setTab('log')}>
          记录
        </button>
      </div>

      {err && <div className="pane-error">{err}</div>}

      <div className="curate-body">
        {tab === 'edit' && (
          <>
            <input
              className="curate-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索节点名 / 文件"
            />
            <div className="curate-list">
              {filtered.map((n) => (
                <button
                  key={n.vid}
                  type="button"
                  className={`curate-item${n.vid === vid ? ' active' : ''}`}
                  onClick={() => setVid(n.vid)}
                >
                  <span className="curate-item-name">{n.qname}</span>
                  {n.origin === 'manual' && <span className="curate-manual">人补</span>}
                </button>
              ))}
              {filtered.length === 0 && <div className="faint curate-empty">没有匹配的节点</div>}
            </div>

            {current && (
              <div className="curate-form">
                <label>
                  名字
                  <input value={patch.name} onChange={(e) => setPatch({ ...patch, name: e.target.value })} />
                </label>
                <label>
                  类型
                  <input value={patch.kind} onChange={(e) => setPatch({ ...patch, kind: e.target.value })} />
                </label>
                <label>
                  文件
                  <input value={patch.file} onChange={(e) => setPatch({ ...patch, file: e.target.value })} />
                </label>
                <label>
                  行
                  <input
                    type="number"
                    value={patch.line}
                    onChange={(e) => setPatch({ ...patch, line: Number(e.target.value) || 0 })}
                  />
                </label>
                <div className="curate-actions">
                  <button type="button" className="btn primary" disabled={busy} onClick={() => void saveNode()}>
                    保存修改
                  </button>
                  <button type="button" className="link-btn" onClick={() => setPending(current)}>
                    <Trash2 size={11} /> 删除节点
                  </button>
                </div>

                <div className="curate-edges">
                  <div className="curate-edges-title">出边 {edges.out.length}</div>
                  {edges.out.map((e) => edgeRow(e, 'out'))}
                  <div className="curate-edges-title">入边 {edges.in.length}</div>
                  {edges.in.map((e) => edgeRow(e, 'in'))}
                </div>

                <div className="curate-link">
                  <select value={linkTo} onChange={(e) => setLinkTo(e.target.value)}>
                    <option value="">连到…</option>
                    {nodes
                      .filter((n) => n.vid !== vid)
                      .slice(0, 300)
                      .map((n) => (
                        <option key={n.vid} value={n.vid}>
                          {n.qname}
                        </option>
                      ))}
                  </select>
                  <select value={linkType} onChange={(e) => setLinkType(e.target.value)}>
                    {EDGE_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn ghost" onClick={() => void addEdge()}>
                    <Plus size={12} /> 连
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'add' && (
          <div className="curate-form">
            <label>
              名字
              <input
                value={newNode.name}
                onChange={(e) => setNewNode({ ...newNode, name: e.target.value })}
                placeholder="必填"
              />
            </label>
            <label>
              类型
              <input
                value={newNode.kind}
                onChange={(e) => setNewNode({ ...newNode, kind: e.target.value })}
                placeholder="function / type / file"
              />
            </label>
            <label>
              文件
              <input
                value={newNode.file}
                onChange={(e) => setNewNode({ ...newNode, file: e.target.value })}
                placeholder="a.c（可空）"
              />
            </label>
            <label>
              行
              <input
                type="number"
                value={newNode.line}
                onChange={(e) => setNewNode({ ...newNode, line: Number(e.target.value) || 0 })}
              />
            </label>
            <div className="curate-actions">
              <button type="button" className="btn primary" disabled={busy} onClick={() => void addNode()}>
                加进图里
              </button>
            </div>
          </div>
        )}

        {tab === 'log' && (
          <div className="curate-log">
            {log.length === 0 && <div className="faint curate-empty">还没有改图记录</div>}
            {log.map((it) => (
              <div key={it.id} className="curate-log-item">
                <div className="curate-log-head">
                  <span className="curate-log-action">{ACTION_LABEL[it.action] || it.action}</span>
                  <span className="faint">{new Date(it.at).toLocaleString()}</span>
                </div>
                <div className="curate-log-reason">{it.reason}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={!!pending}
        title="删除节点"
        message={`删除「${pending?.qname || pending?.name || ''}」？连到它的边会一起删掉。`}
        onConfirm={() => void doRemoveNode()}
        onCancel={() => setPending(null)}
      />
    </div>
  )
}
