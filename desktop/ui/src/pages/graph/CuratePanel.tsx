/**
 * ★★★ 改图面板：解析不准时的“轻量修补工具”
 *
 * 保留后端六种动作，但 UI 不再暴露数据库字段：
 *   · 修节点：改名 / 类型 / 文件与行号 / 删除
 *   · 补关系：选起点 → 搜目标 → 选中文关系 → 一条动作
 *   · 加节点：只问名字、类型；代码项目才展开文件和行号
 *
 * 修改理由常驻一行，不再用弹窗打断操作。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronUp,
  GitBranch,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type { GraphNode } from '../../lib/mergeGraph'
import { kindLabel } from '../../lib/kindLabel'

interface Props {
  open: boolean
  projectRef: string
  nodes: GraphNode[]
  onClose: () => void
  onChanged: () => void
  canReparse?: boolean
  blank?: boolean
}

interface EdgeRow {
  id: number
  src_vid: number
  dst_vid: number
  kind: string
  origin: string
  line?: number
  to_name?: string
  from_name?: string
  to_file?: string
  from_file?: string
}

type Mode = 'node' | 'edge' | 'add'

const REASON_CHIPS = ['解析漏了', '解析连错', '名字不对', '补关系', '去掉噪声']

const KIND_OPTIONS = [
  { value: 'function', label: '函数' },
  { value: 'type', label: '类型 / 类' },
  { value: 'file', label: '文件' },
  { value: 'variable', label: '变量' },
]

const BLANK_KIND_OPTIONS = ['概念', '人物', '地点', '事件', '主题', '其它']

const EDGE_KINDS = [
  { value: 'call', label: '调用' },
  { value: 'imports', label: '导入' },
  { value: 'contains', label: '包含' },
  { value: 'extends', label: '继承' },
  { value: 'implements', label: '实现' },
]

const EDGE_LABEL: Record<string, string> = {
  call: '调用',
  calls: '调用',
  invoke: '调用',
  invokes: '调用',
  imports: '导入',
  import: '导入',
  contains: '包含',
  extends: '继承',
  implements: '实现',
  reference: '引用',
  references: '引用',
}

function edgeLabel(kind: string): string {
  return EDGE_LABEL[kind] || kind
}

async function curate(projectRef: string, payload: Record<string, unknown>) {
  const r = await fetch(`/api/projects/${encodeURIComponent(projectRef)}/curate/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const j = await r.json()
  if (!j.ok) throw new Error(j.error || '改图失败')
  return j.data
}

function SelectorRow({
  node,
  active,
  action,
  actionLabel,
  onSelect,
  onAction,
}: {
  node: GraphNode
  active: boolean
  action?: boolean
  actionLabel?: string
  onSelect: () => void
  onAction?: () => void
}) {
  return (
    <div
      onClick={onSelect}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '7px 8px',
        border: active ? '1px solid rgba(37,99,235,.35)' : '1px solid transparent',
        borderRadius: 8,
        background: active ? 'var(--accent-soft, #eff6ff)' : 'transparent',
        cursor: 'pointer',
      }}
    >
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 12, fontWeight: active ? 600 : 400, color: 'var(--text-main)' }}>
          {node.name}
        </div>
        <div className="faint" style={{ fontSize: 10.5, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {node.rel_path ? `${node.rel_path}:${node.line}` : kindLabel(node.kind)}
        </div>
      </div>
      <span className="faint" style={{ fontSize: 10.5, flex: 'none' }}>
        {kindLabel(node.kind)}
      </span>
      {action && onAction && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onAction() }}
          style={{
            border: '1px solid var(--card-border)',
            background: '#fff',
            borderRadius: 6,
            padding: '2px 7px',
            fontSize: 10.5,
            cursor: 'pointer',
            color: 'var(--accent, #2563eb)',
            flex: 'none',
          }}
        >
          {actionLabel || '连到'}
        </button>
      )}
    </div>
  )
}

function EdgeItem({
  text,
  file,
  manual,
  onDelete,
}: {
  text: string
  file?: string
  manual: boolean
  onDelete: () => void
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 0', borderBottom: '1px dashed var(--card-border)' }}>
      <span style={{ fontSize: 11.5, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {text}
      </span>
      {manual && (
        <span style={{ fontSize: 9.5, color: '#8a6d00', border: '1px solid #e5d9a8', borderRadius: 3, padding: '0 3px', flex: 'none' }}>
          人补
        </span>
      )}
      <span className="faint" style={{ fontSize: 10, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {file}
      </span>
      <button
        type="button"
        title="删除这条关系"
        onClick={onDelete}
        style={{ marginLeft: 'auto', border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-faint)', padding: 2 }}
      >
        <Trash2 size={11} />
      </button>
    </div>
  )
}

export default function CuratePanel({
  open,
  projectRef,
  nodes,
  onClose,
  onChanged,
  canReparse = true,
  blank = false,
}: Props) {
  const [mode, setMode] = useState<Mode>('node')
  const [q, setQ] = useState('')
  const [sel, setSel] = useState<GraphNode | null>(null)
  const [edges, setEdges] = useState<{ out: EdgeRow[]; in: EdgeRow[] }>({ out: [], in: [] })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [reason, setReason] = useState(REASON_CHIPS[0])
  const [edgeKind, setEdgeKind] = useState('call')
  const [advanced, setAdvanced] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmReparse, setConfirmReparse] = useState(false)

  const [editName, setEditName] = useState('')
  const [editKind, setEditKind] = useState('')
  const [editLine, setEditLine] = useState('')
  const [editLineEnd, setEditLineEnd] = useState('')

  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState(blank ? BLANK_KIND_OPTIONS[0] : 'function')
  const [newFile, setNewFile] = useState('')
  const [newLine, setNewLine] = useState('')
  const [newLineEnd, setNewLineEnd] = useState('')

  const hits = useMemo(() => {
    const kw = q.trim().toLowerCase()
    const list = kw
      ? nodes.filter((n) => n.name.toLowerCase().includes(kw) || (n.rel_path || '').toLowerCase().includes(kw))
      : []
    return list.slice(0, 80)
  }, [q, nodes])

  const loadEdges = useCallback(async (vid: number) => {
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(projectRef)}/edges/?vid=${vid}`)
      const j = await r.json()
      if (j.ok) setEdges({ out: j.data.out || [], in: j.data.in || [] })
    } catch {
      setEdges({ out: [], in: [] })
    }
  }, [projectRef])

  useEffect(() => {
    if (!sel) {
      setEdges({ out: [], in: [] })
      return
    }
    setEditName(sel.name)
    setEditKind(sel.kind)
    setEditLine(String((sel as { line?: number }).line ?? ''))
    const endLine = (sel as { line_end?: number | null }).line_end ?? -1
    setEditLineEnd(endLine > 0 ? String(endLine) : '')
    setAdvanced(false)
    setConfirmDelete(false)
    void loadEdges(sel.vid)
  }, [sel, loadEdges])

  if (!open) return null

  const run = async (action: string, payload: Record<string, unknown>, okText: string) => {
    const why = reason.trim()
    if (!why) {
      setErr('选一句修改原因，或自己写一句')
      return
    }
    setBusy(true)
    setErr('')
    setNotice('')
    try {
      if (action === 'reparse') {
        const r = await fetch(`/api/projects/${encodeURIComponent(projectRef)}/parse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true, reason: why }),
        })
        const j = await r.json()
        if (!j.ok) throw new Error(j.error || '重新解析失败')
        const tr = j.data?.stats?.truncated
        setNotice(tr ? `已重建，但没读完全部文件：${tr}` : `已重建：${j.data?.stats?.nodes ?? '?'} 个节点，${j.data?.stats?.edges ?? '?'} 条关系`)
      } else {
        await curate(projectRef, { action, reason: why, ...payload })
        setNotice(okText)
      }
      setConfirmDelete(false)
      setConfirmReparse(false)
      onChanged()
      if (sel) await loadEdges(sel.vid)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const saveNode = () => {
    if (!sel) return
    if (!editName.trim()) {
      setErr('名字不能为空')
      return
    }
    void run('update_node', {
      vid: sel.vid,
      name: editName.trim(),
      kind: editKind.trim() || sel.kind,
      line: editLine.trim() === '' ? undefined : Number(editLine),
      line_end: editLineEnd.trim() === '' ? undefined : Number(editLineEnd),
    }, `已更新「${editName.trim()}」`)
  }

  const addNode = () => {
    if (!newName.trim()) {
      setErr('先写个名字')
      return
    }
    const kind = newKind.trim() || (blank ? '概念' : 'function')
    if (blank) {
      void run('add_node', { kind, name: newName.trim() }, `已添加「${newName.trim()}」`)
      setNewName('')
      return
    }
    const ln = Number(newLine) || 0
    const le = Number(newLineEnd) || -1
    if (ln < 0) {
      setErr('起始行不能是负数')
      return
    }
    void run('add_node', {
      kind,
      name: newName.trim(),
      rel_path: newFile.trim(),
      line: ln,
      line_end: le >= ln ? le : -1,
    }, `已添加「${newName.trim()}」`)
    setNewName('')
    setNewFile('')
    setNewLine('')
    setNewLineEnd('')
  }

    const kindChoices = blank
      ? BLANK_KIND_OPTIONS.map((v) => ({ value: v, label: v }))
      : KIND_OPTIONS
    const editKindChoices = kindChoices.some((k) => k.value === editKind)
      ? kindChoices
      : [{ value: editKind, label: kindLabel(editKind) || '当前类型' }, ...kindChoices]


  const backToSearch = () => {
    setSel(null)
    setConfirmDelete(false)
    setErr('')
  }


  const modeButton = (value: Mode, label: string) => ({
    type: 'button' as const,
    onClick: () => { setMode(value); setSel(null); setErr('') },
    style: {
      flex: 1,
      border: 'none',
      background: mode === value ? 'var(--accent, #2563eb)' : 'transparent',
      color: mode === value ? '#fff' : 'var(--text-muted, #64748b)',
      borderRadius: 8,
      padding: '6px 10px',
      fontSize: 12,
      cursor: 'pointer',
      fontWeight: mode === value ? 600 : 400,
    },
  })

  const inputStyle = { width: '100%', fontSize: 12, boxSizing: 'border-box' as const }
  const softButton = {
    type: 'button' as const,
    border: '1px solid var(--card-border)',
    background: '#fff',
    borderRadius: 8,
    padding: '6px 10px',
    fontSize: 11.5,
    cursor: 'pointer',
    color: 'var(--text-main)',
  }

  return (
    <aside
      style={{
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        width: 468,
        maxWidth: '94vw',
        zIndex: 60,
        background: 'var(--surface, #fff)',
        borderLeft: '1px solid var(--card-border)',
        boxShadow: '-16px 0 48px rgba(0,0,0,.10)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
        <div style={{ display: 'grid', gridTemplateColumns: '88px minmax(0, 1fr) 28px', alignItems: 'center', gap: 8, padding: '14px 16px 10px' }}>
            {mode === 'node' && sel ? (
              <div style={{ boxSizing: 'border-box', width: 88, height: 28 }}>
                <button
                  type="button"
                  onClick={backToSearch}
                  title="返回搜索"
                  style={{
                    boxSizing: 'border-box',
                    width: '100%',
                    height: '100%',
                    margin: 0,
                    padding: 0,
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-muted)',
                    font: 'inherit',
                    fontSize: 11.5,
                    lineHeight: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-start',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <span style={{ display: 'inline-block', lineHeight: 1 }}>← 返回搜索</span>
                </button>
              </div>
          ) : (
            <div style={{ width: 28, height: 28, borderRadius: 8, background: 'var(--accent-soft, #eff6ff)', display: 'grid', placeItems: 'center', color: 'var(--accent, #2563eb)' }}>
              <GitBranch size={15} />
            </div>
          )}
          <div style={{ minWidth: 0, textAlign: 'center' }}>
            <div style={{ fontSize: 14, fontWeight: 650 }}>
              {mode === 'node' && sel ? '修改节点' : '修补图谱'}
            </div>
            <div className="faint" style={{ fontSize: 10.5, marginTop: 1 }}>解析不准的地方，在这里补</div>
          </div>
          <button type="button" onClick={onClose} style={{ ...softButton, border: 'none', padding: 6 }}>
            <X size={14} />
          </button>
      </div>

      <div style={{ padding: '0 16px 10px' }}>
        <div style={{ display: 'flex', gap: 4, padding: 3, borderRadius: 10, background: 'rgba(127,127,127,.08)' }}>
          <button {...modeButton('node', '修节点')}>修节点</button>
          <button {...modeButton('edge', '补关系')}>补关系</button>
          <button {...modeButton('add', '加节点')}>加节点</button>
        </div>
      </div>

        {!(mode === 'node' && !sel) && (
      <div style={{ margin: '0 16px 10px', padding: '8px 10px', borderRadius: 10, border: '1px solid var(--card-border)', background: 'var(--card, #fff)' }}>
        <div className="faint" style={{ fontSize: 10.5, marginBottom: 6 }}>这次修改的原因</div>
        <div style={{ display: 'flex', gap: 5, overflowX: 'auto', paddingBottom: 4 }}>
          {REASON_CHIPS.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setReason(r)}
              style={{
                flex: 'none',
                border: reason === r ? '1px solid var(--accent, #2563eb)' : '1px solid var(--card-border)',
                background: reason === r ? 'var(--accent-soft, #eff6ff)' : 'transparent',
                color: reason === r ? 'var(--accent, #2563eb)' : 'var(--text-muted)',
                borderRadius: 999,
                padding: '2px 8px',
                fontSize: 10.5,
                cursor: 'pointer',
              }}
            >
              {r}
            </button>
          ))}
        </div>
        <input
          className="input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="或写一句具体原因"
          style={{ ...inputStyle, marginTop: 4 }}
        />
      </div>
        )}

        {mode !== 'add' && !(mode === 'node' && sel) && (
        <div style={{ padding: '0 16px 10px' }}>
          <div style={{ position: 'relative' }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, opacity: .5 }} />
            <input
              className="input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={mode === 'edge' ? (sel ? '搜索要连到的节点' : '搜索起点节点') : '搜索节点名 / 文件'}
              style={{ ...inputStyle, paddingLeft: 28 }}
            />
          </div>
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 16px 16px' }}>
        {err && <div style={{ color: '#c00', fontSize: 11.5, marginBottom: 8 }}>{err}</div>}
        {notice && (
          <div style={{ padding: '7px 9px', marginBottom: 10, borderRadius: 8, background: 'var(--accent-soft, #eff6ff)', color: 'var(--accent, #2563eb)', fontSize: 11.5, lineHeight: 1.6 }}>
            {notice}
          </div>
        )}

        {mode === 'node' && (
          !sel ? (
            <>
              <div className="faint" style={{ fontSize: 11.5, marginBottom: 6 }}>搜索要修补的节点</div>
              <div style={{ margin: '0 -8px 8px', maxHeight: 300, overflowY: 'auto' }}>
                {hits.map((n) => (
                  <SelectorRow
                    key={n.vid}
                    node={n}
                    active={false}
                    onSelect={() => setSel(n)}
                  />
                ))}
                {!q.trim() ? (
                  <div className="faint" style={{ fontSize: 11.5, padding: 10 }}>输入节点名或文件路径后，才会显示匹配结果。</div>
                ) : hits.length === 0 ? (
                  <div className="faint" style={{ fontSize: 11.5, padding: 10 }}>没找到节点，可以换个关键词或切到「加节点」。</div>
                ) : null}
              </div>
            </>
          ) : sel ? (
            <>
              <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--card-border)', background: 'var(--card, #fff)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <Pencil size={13} style={{ color: 'var(--accent, #2563eb)' }} />
                  <b style={{ fontSize: 12.5 }}>{sel.name}</b>
                  <span className="faint" style={{ fontSize: 10.5, marginLeft: 'auto' }}>{kindLabel(sel.kind)}</span>
                </div>
                <div className="faint" style={{ fontSize: 10.5, marginBottom: 8 }}>
                  {sel.rel_path ? `${sel.rel_path}:${sel.line}` : '没有文件位置'}
                </div>
                <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="名字" style={inputStyle} />
                <select
                  className="input"
                  value={editKind}
                  onChange={(e) => setEditKind(e.target.value)}
                  style={{ ...inputStyle, marginTop: 6 }}
                >
                  {editKindChoices.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                </select>
                <button type="button" onClick={() => setAdvanced((v) => !v)} style={{ ...softButton, border: 'none', background: 'transparent', padding: '6px 0 0', color: 'var(--text-muted)' }}>
                  {advanced ? <ChevronUp size={11} /> : <ChevronDown size={11} />} 更多：文件与行号
                </button>
                {advanced && (
                  <div style={{ marginTop: 6 }}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input className="input" value={editLine} onChange={(e) => setEditLine(e.target.value)} placeholder="起始行" style={inputStyle} />
                      <input className="input" value={editLineEnd} onChange={(e) => setEditLineEnd(e.target.value)} placeholder="结束行（可空）" style={inputStyle} />
                    </div>
                    <div className="faint" style={{ fontSize: 10.5, marginTop: 6, lineHeight: 1.6 }}>改行号会重新计算节点身份，笔记锚点可能跟着变。</div>
                  </div>
                )}
                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    onClick={saveNode}
                    disabled={busy}
                    style={{ ...softButton, width: '100%', background: 'var(--accent, #2563eb)', color: '#fff', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}
                  >
                    保存修改
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!confirmDelete) { setConfirmDelete(true); return }
                      void run('remove_node', { vid: sel.vid }, `已删除「${sel.name}」`)
                    }}
                    disabled={busy}
                    style={{ ...softButton, width: '100%', marginTop: 8, color: '#c00', borderColor: '#fecaca', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7 }}
                  >
                    <Trash2 size={11} /> {confirmDelete ? '确认删除节点' : '删除节点'}
                  </button>
                </div>
              </div>
            </>
          ) : null
        )}


        {mode === 'edge' && (
          <>
            {!sel ? (
              <>
                <div className="faint" style={{ fontSize: 11.5, marginBottom: 6 }}>第一步：选起点</div>
                <div style={{ margin: '0 -8px', maxHeight: 300, overflowY: 'auto' }}>
                  {hits.map((n) => <SelectorRow key={n.vid} node={n} active={false} onSelect={() => setSel(n)} />)}
                  {!q.trim() && <div className="faint" style={{ fontSize: 11.5, padding: 10 }}>输入节点名或文件路径，再选择起点。</div>}
                </div>
              </>
            ) : (
              <>
                <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--card-border)', background: 'var(--card, #fff)', marginBottom: 10 }}>
                  <div className="faint" style={{ fontSize: 10.5, marginBottom: 4 }}>起点</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <b style={{ fontSize: 12.5 }}>{sel.name}</b>
                    <span className="faint" style={{ fontSize: 10.5, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sel.rel_path}</span>
                    <button type="button" onClick={() => setSel(null)} style={{ ...softButton, marginLeft: 'auto', padding: '2px 7px', fontSize: 10.5 }}>更换</button>
                  </div>
                </div>
                  <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--card-border)', background: 'var(--card, #fff)', marginBottom: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 4 }}>
                      <b style={{ fontSize: 12 }}>现有关系</b>
                      <span className="faint" style={{ fontSize: 10.5, marginLeft: 6 }}>{edges.out.length + edges.in.length} 条</span>
                    </div>
                    {edges.out.map((e) => (
                      <EdgeItem
                        key={`o-${e.id}`}
                        text={`→ ${e.to_name || e.dst_vid}`}
                        file={e.to_file}
                        manual={e.origin === 'manual'}
                        onDelete={() => void run('remove_edge', { id: e.id }, '已删除这条关系')}
                      />
                    ))}
                    {edges.in.map((e) => (
                      <EdgeItem
                        key={`i-${e.id}`}
                        text={`← ${e.from_name || e.src_vid}`}
                        file={e.from_file}
                        manual={e.origin === 'manual'}
                        onDelete={() => void run('remove_edge', { id: e.id }, '已删除这条关系')}
                      />
                    ))}
                    {edges.out.length === 0 && edges.in.length === 0 && (
                      <div className="faint" style={{ fontSize: 11.5, paddingTop: 4 }}>没有关系，可以在下面添加。</div>
                    )}
                  </div>


                <div style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 8 }}>
                  {EDGE_KINDS.map((k) => (
                    <button
                      key={k.value}
                      type="button"
                      onClick={() => setEdgeKind(k.value)}
                      style={{
                        flex: 'none',
                        border: edgeKind === k.value ? '1px solid var(--accent, #2563eb)' : '1px solid var(--card-border)',
                        background: edgeKind === k.value ? 'var(--accent-soft, #eff6ff)' : 'transparent',
                        color: edgeKind === k.value ? 'var(--accent, #2563eb)' : 'var(--text-muted)',
                        borderRadius: 999,
                        padding: '3px 9px',
                        fontSize: 10.5,
                        cursor: 'pointer',
                      }}
                    >
                      {k.label}
                    </button>
                  ))}
                </div>

                <div className="faint" style={{ fontSize: 11.5, marginBottom: 6 }}>第二步：选目标</div>
                <div style={{ margin: '0 -8px', maxHeight: 300, overflowY: 'auto' }}>
                  {hits.filter((n) => n.vid !== sel.vid).map((n) => (
                    <SelectorRow
                      key={n.vid}
                      node={n}
                      active={false}
                      action
                      actionLabel="连到"
                      onSelect={() => setSel(n)}
                      onAction={() => void run('add_edge', { from: sel.vid, to: n.vid, type: edgeKind }, `已添加：${sel.name} → ${n.name}`)}
                    />
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {mode === 'add' && (
          <div style={{ padding: '12px', borderRadius: 10, border: '1px solid var(--card-border)', background: 'var(--card, #fff)' }}>
            <div className="faint" style={{ fontSize: 10.5, marginBottom: 6 }}>新节点</div>
            <input className="input" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="名字" style={inputStyle} />
            <select
              className="input"
              value={newKind}
              onChange={(e) => setNewKind(e.target.value)}
              style={{ ...inputStyle, marginTop: 6 }}
            >
              {kindChoices.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
            {!blank && (
              <>
                <button type="button" onClick={() => setAdvanced((v) => !v)} style={{ ...softButton, border: 'none', background: 'transparent', padding: '6px 0 0', color: 'var(--text-muted)' }}>
                  {advanced ? <ChevronUp size={11} /> : <ChevronDown size={11} />} 更多：文件与行号
                </button>
                {advanced && (
                  <div style={{ marginTop: 6 }}>
                    <input className="input" value={newFile} onChange={(e) => setNewFile(e.target.value)} placeholder="文件路径" style={{ ...inputStyle, marginBottom: 6 }} />
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input className="input" value={newLine} onChange={(e) => setNewLine(e.target.value)} placeholder="起始行" style={inputStyle} />
                      <input className="input" value={newLineEnd} onChange={(e) => setNewLineEnd(e.target.value)} placeholder="结束行" style={inputStyle} />
                    </div>
                  </div>
                )}
              </>
            )}
            <button
              type="button"
              onClick={addNode}
              disabled={busy}
              style={{ ...softButton, background: 'var(--accent, #2563eb)', color: '#fff', border: 'none', width: '100%', marginTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, lineHeight: 1 }}
            >
              <Plus size={11} /> 添加节点
            </button>
          </div>
        )}
      </div>

      {canReparse && (
        <div style={{ borderTop: '1px solid var(--card-border)', padding: '10px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Link2 size={12} className="faint" />
            <span className="faint" style={{ fontSize: 10.5 }}>图不完整 / 解析出错？</span>
            <button
              type="button"
              onClick={() => {
                if (!confirmReparse) { setConfirmReparse(true); return }
                void run('reparse', {}, '已重新解析')
              }}
              disabled={busy}
              style={{ ...softButton, border: 'none', padding: '3px 6px', color: confirmReparse ? '#c00' : 'var(--accent, #2563eb)' }}
            >
              <RefreshCw size={11} /> {confirmReparse ? '确认重新解析' : '重新解析'}
            </button>
          </div>
          <div className="faint" style={{ fontSize: 10, marginTop: 4 }}>人手补的节点和边会保留。</div>
        </div>
      )}
    </aside>
  )
}
