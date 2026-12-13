import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { invoke } from '../api'
import { nodeKindMeta } from '../lib/kindMeta'
import type { WritingProgress as Progress } from '../../../shared/contract'

interface Props {
  projectRef: string
  /** 解析完成等时机递增，用来重新统计 */
  version: number
}

const STORE_KEY = (ref: string) => `astrolabe.progress.${ref}`

export default function WritingProgress({ projectRef, version }: Props) {
  const [data, setData] = useState<Progress | null>(null)
  const [open, setOpen] = useState(true)

  useEffect(() => {
    setOpen(localStorage.getItem(STORE_KEY(projectRef)) !== '1')
  }, [projectRef])

  useEffect(() => {
    invoke('progress.writing', projectRef)
      .then(setData)
      .catch(() => setData(null))
  }, [projectRef, version])

  useEffect(() => {
    localStorage.setItem(STORE_KEY(projectRef), open ? '0' : '1')
  }, [open, projectRef])

  if (!data || data.nodes === 0) return null

  const rows = data.byKind.filter((r) => ['file', 'type', 'function'].includes(r.kind))

  return (
    <div className="wp-card">
      <button type="button" className="wp-head" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>写作进度</span>
        <span className="faint">
          {data.summary} / {data.nodes}
        </span>
      </button>
      {open && (
        <div className="wp-body">
          {rows.map((r) => {
            const pct = r.total ? Math.round((r.covered / r.total) * 100) : 0
            const km = nodeKindMeta(r.kind)
            return (
              <div key={r.kind} className="wp-row">
                <span className="wp-label">{km.label}</span>
                <span className="wp-bar">
                  <i style={{ width: `${pct}%`, background: km.color }} />
                </span>
                <span className="wp-num faint">
                  {r.covered}/{r.total}
                </span>
              </div>
            )
          })}
          <div className="faint wp-note">
            还有 {Math.max(0, data.nodes - data.summary)} 个节点没写小结 · 已有笔记 {data.noted} 个节点
          </div>
        </div>
      )}
    </div>
  )
}
