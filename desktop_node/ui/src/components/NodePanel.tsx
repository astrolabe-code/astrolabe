import { useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { invoke } from '../api'
import { nodeKindMeta } from '../lib/kindMeta'
import NoteSection from './NoteSection'
import type { GraphNode } from '../../../shared/contract'

interface Props {
  projectRef: string
  nodeVid: number
  onOpen: (ref: string, title: string) => void
}

/** 节点头部 + 该节点按类分盒的笔记 */
export default function NodePanel({ projectRef, nodeVid, onOpen }: Props) {
  const [node, setNode] = useState<GraphNode | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!nodeVid) {
      setNode(null)
      return
    }
    invoke('graph.nodes', projectRef)
      .then((nodes) => setNode(nodes.find((n) => n.vid === nodeVid) ?? null))
      .catch(() => setNode(null))
  }, [projectRef, nodeVid])

  if (!nodeVid) {
    return <div className="pane node-panel"><div className="pane-empty faint">从左边选一个节点，再写笔记</div></div>
  }

  const km = nodeKindMeta(node?.kind)

  const create = async () => {
    try {
      const n = await invoke('notes.save', projectRef, '', '', '', nodeVid, 'flash')
      onOpen(n.ref, n.title)
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <div className="pane node-panel">
      <div className="node-head">
        <span className="node-head-dot" style={{ background: km.color }} />
        <span className="node-head-name" title={node ? `${node.file}:${node.line}` : ''}>
          {node?.qname || node?.name || '（节点）'}
        </span>
        <span className="node-head-badge" style={{ color: km.color, borderColor: km.color }}>
          {km.label}
        </span>
        {node?.file && (
          <span className="faint node-head-path">
            {node.file}:{node.line}
          </span>
        )}
        <button type="button" className="btn ghost node-head-add" onClick={() => void create()}>
          <Plus size={13} /> 新建笔记
        </button>
      </div>
      {error && <div className="pane-error">{error}</div>}
      <NoteSection projectRef={projectRef} nodeVid={nodeVid} onOpen={onOpen} />
    </div>
  )
}
