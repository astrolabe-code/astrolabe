import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Search, Trash2, X } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'

import { personalApi } from '../api/personal'
import { errorMessage } from '../api/errors'
import { KIND_META, NOTE_KINDS } from '../lib/kindMeta'
import { KIND_LABEL, kindColor, kindLabel } from '../lib/kindLabel'
import type { NoteKind } from '../api/types'
import Explorer from './layout/Explorer'
import { ribbonActions, subscribeRibbon, type PanelKind } from '../lib/ribbonBus'
import { openTab } from '../lib/tabBus'

interface RibbonPanelProps {
  kind: PanelKind
  onClose: () => void
}

const TITLE: Record<PanelKind, string> = {
  search: '搜索',
  explorer: '目录',
  graph: '图谱',
}

/**
 * ★★ **功能面板**（Obsidian 的侧边 dock）
 *
 * 从 ribbon 右侧挤压展开，不盖住内容区。三个入口：文件树 / 跨项目搜索 / 思考模式。
 */
export default function RibbonPanel({ kind, onClose }: RibbonPanelProps) {
  const nav = useNavigate()
  const { pathname } = useLocation()
  const m = pathname.match(/^\/p\/([^/]+)/)
  const projectRef = m ? decodeURIComponent(m[1]) : ''
  const curVid = useSyncExternalStore(subscribeRibbon, () => ribbonActions().currentNodeVid)
  const codeData = useSyncExternalStore(subscribeRibbon, () => ribbonActions().codeData)
    const graphView = useSyncExternalStore(subscribeRibbon, () => ribbonActions().graphView)
    const graphTools = useSyncExternalStore(subscribeRibbon, () => ribbonActions().graphTools)

  /** ★ 搜索结果跳笔记：命中里就有标题，直接拿它开标签 */
  const go = (path: string, title?: string) => {
    if (title) openTab(path, title)
    onClose()
    nav(path)
  }

  return (
      <div
        style={{
          // ★ 尺寸交给 SplitPane 的容器（grid stretch 自动撑满），
          //   这里只管内部纵向排版
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--card, #fff)',
          minHeight: 0,
          minWidth: 0,
        }}
    >
      {/* ★ 目录面板不需要标题行（所有者：「有信息行了，没必要整那么多」）；
          收起面板点 Ribbon 上同一个图标即可 */}
      {kind !== 'explorer' && (
        <div
          style={{
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            padding: '8px 12px',
            borderBottom: '1px solid var(--card-border)',
          }}
        >
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>{TITLE[kind]}</span>
          {kind === 'graph' && graphTools && (
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 2 }}>
              {graphTools}
            </div>
          )}
          <button
            type="button"
            onClick={onClose}
            title="收起面板"
            style={{
              marginLeft: kind === 'graph' && graphTools ? 0 : 'auto',
              border: 0,
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--text-sub)',
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: kind === 'graph' ? 'flex' : 'block',
          flexDirection: kind === 'graph' ? 'column' : undefined,
          overflow: kind === 'graph' ? 'hidden' : 'auto',
        }}
      >
          {kind === 'explorer' && !codeData && (
            <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted, #94a3b8)', lineHeight: 1.8 }}>
              目录会在打开图谱页后出现。
              <br />
              <span style={{ fontSize: 11 }}>图谱页注册文件树与源码数据，这里与右侧代码栏共享。</span>
            </div>
          )}
          {kind === 'explorer' && codeData && (
            <Explorer
              projectRef={projectRef}
              tree={codeData.tree}
              treeError={codeData.treeError}
              expanded={codeData.expanded}
              onToggleDir={codeData.toggleDir}
              activePath={codeData.activePath}
              onPickFile={(path) => {
                const openSource = ribbonActions().openSource
                if (openSource) openSource({ path, sourceMode: 'file' })
                else codeData.pickFile(path)
              }}
              onOpenNote={(n) => {
                // ★ 图谱页注册了 openNote ⇒ 在右栏 tab 里打开；其余页面仍走路由
                const open = ribbonActions().openNote
                if (open) {
                  open({ ref: n.ref, nodeId: n.node_id, title: n.title })
                } else {
                  go(`/p/${encodeURIComponent(projectRef)}/notes/${encodeURIComponent(n.ref)}`, n.title)
                }
              }}
              selectedVid={curVid ?? null}
            />
          )}
        {kind === 'graph' && (
          graphView ?? (
            <div style={{ padding: 20, fontSize: 12, color: 'var(--text-faint)' }}>
              打开图谱页后在这里显示图谱。
            </div>
          )
        )}
        {kind === 'search' && <SearchPane onNavigate={go} />}
      </div>
    </div>
  )
}

  type SearchTarget = 'note' | 'node'
  interface SearchNoteHit {
    ref: string
    title: string
    project_ref: string
    project: string
    snippet: string
    kind: string
  }
  interface SearchNodeHit {
    vid: number
    name: string
    qname: string
    rel_path: string
    line: number
    kind: string
    project: string
    project_ref: string
  }

  function SearchPane({ onNavigate }: { onNavigate: (path: string, title?: string) => void }) {
    const [q, setQ] = useState('')
    const [target, setTarget] = useState<SearchTarget>('note')
    const [kind, setKind] = useState('')
    const [notes, setNotes] = useState<SearchNoteHit[]>([])
    const [nodes, setNodes] = useState<SearchNodeHit[]>([])

    const kindOptions = target === 'note'
      ? NOTE_KINDS.map((k) => ({ value: k, label: KIND_META[k].label }))
      : Object.keys(KIND_LABEL).map((k) => ({ value: k, label: kindLabel(k) }))

    useEffect(() => {
      if (!q.trim()) {
        setNotes([])
        setNodes([])
        return
      }
      let alive = true
      const t = window.setTimeout(() => {
        personalApi
          .searchCards(q.trim(), undefined, kind || undefined, target)
          .then((d) => {
            if (!alive) return
            setNotes(target === 'node' ? [] : (d.notes || []))
            setNodes(target === 'note' ? [] : (d.nodes || []))
          })
          .catch(() => {
            if (!alive) return
            setNotes([])
            setNodes([])
          })
      }, 250)
      return () => {
        alive = false
        window.clearTimeout(t)
      }
    }, [q, kind, target])

    const switchTarget = (next: SearchTarget) => {
      if (next === target) return
      setTarget(next)
      setKind('')
      setNotes([])
      setNodes([])
    }

    const resultCount = target === 'note' ? notes.length : nodes.length

    return (
      <div style={{ padding: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Search size={14} className="faint" />
          <input
            autoFocus
            className="input"
            placeholder={target === 'note' ? '搜笔记（所有项目）' : '搜节点（所有项目）'}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ flex: 1, minWidth: 0, fontSize: 12.5 }}
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
          <select
            className="input"
            aria-label="搜索对象"
            title="搜索对象"
            value={target}
            onChange={(e) => switchTarget(e.target.value as SearchTarget)}
            style={{ width: 72, flex: 'none', padding: '4px 6px', fontSize: 11.5 }}
          >
            <option value="note">笔记</option>
            <option value="node">节点</option>
          </select>
          <select
            className="input"
            aria-label={target === 'note' ? '按笔记类型筛选' : '按节点类型筛选'}
            title={target === 'note' ? '按笔记类型筛选' : '按节点类型筛选'}
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            style={{ flex: 1, minWidth: 0, padding: '4px 6px', fontSize: 11.5 }}
          >
            <option value="">全部类型</option>
            {kindOptions.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>

        <div style={{ marginTop: 10 }}>
          {target === 'note' && notes.map((h) => (
            <button
              key={`${h.project_ref}/${h.ref}`}
              type="button"
              onClick={() =>
                onNavigate(
                  `/p/${encodeURIComponent(h.project_ref)}/notes/${h.ref}`,
                  h.title || '笔记',
                )
              }
              style={{
                display: 'block', width: '100%', textAlign: 'left',
                padding: '7px 8px', marginBottom: 4,
                border: '1px solid var(--card-border)', borderRadius: 6,
                background: 'transparent', cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {h.title || '（无标题）'}
                </span>
                {KIND_META[h.kind as NoteKind] && (
                  <span
                    style={{
                      fontSize: 10, padding: '0 5px', borderRadius: 999,
                      border: `1px solid ${KIND_META[h.kind as NoteKind].color}`,
                      color: KIND_META[h.kind as NoteKind].color, whiteSpace: 'nowrap',
                    }}
                  >
                    {KIND_META[h.kind as NoteKind].label}
                  </span>
                )}
              </div>
              <div className="faint" style={{ fontSize: 11 }}>{h.project}</div>
            </button>
          ))}

          {target === 'node' && nodes.map((h) => (
            <button
              key={`${h.project_ref}/${h.vid}`}
              type="button"
              onClick={() =>
                onNavigate(
                  `/p/${encodeURIComponent(h.project_ref)}?node=${h.vid}`,
                  h.name,
                )
              }
              style={{
                display: 'block', width: '100%', textAlign: 'left',
                padding: '7px 8px', marginBottom: 4,
                border: '1px solid var(--card-border)', borderRadius: 6,
                background: 'transparent', cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {h.qname || h.name}
                </span>
                <span
                  style={{
                    fontSize: 10, padding: '0 5px', borderRadius: 999,
                    border: `1px solid ${kindColor(h.kind)}`,
                    color: kindColor(h.kind), whiteSpace: 'nowrap',
                  }}
                >
                  {kindLabel(h.kind)}
                </span>
              </div>
              <div className="faint" style={{ fontSize: 11 }}>
                {h.rel_path}{h.line ? `:${h.line}` : ''} · {h.project}
              </div>
            </button>
          ))}

          {q.trim() && resultCount === 0 && (
            <Hint>{target === 'note' ? '没找到相关笔记' : '没找到相关节点'}</Hint>
          )}
        </div>
      </div>
    )
  }

function Hint({ children }: { children: ReactNode }) {
  return (
    <div className="faint" style={{ padding: 14, fontSize: 12, lineHeight: 1.8 }}>
      {children}
    </div>
  )
}
