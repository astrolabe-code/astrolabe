/**
 * 右栏：上下分栏（复用通用 SplitPane，⛔ 不自己写拖动）。
 *
 *   上 = 代码（你正在读的东西）
 *   下 = 关于当前节点的信息（知识点 / 社区 / 执行流 / 学习路径 / 问答）
 */
import { useEffect, useState } from 'react'
import { personalApi } from '../../api/personal'
import type { SourceFile } from '../../api/code'
import type { GraphNode } from '../../lib/mergeGraph'
import SplitPane from '../../components/SplitPane'
import CodeViewer from '../code/CodeViewer'
import QaPanel from '../code/QaPanel'
import CommunityPanel from './CommunityPanel'
import FlowPanel from './FlowPanel'
import LearningPathPanel from './LearningPathPanel'

export type LowerTab = 'detail' | 'community' | 'flow' | 'path' | 'qa'

interface Props {
  projectRef: string
  node: GraphNode | null
  source: SourceFile | null
  sourceError: string
  loading: boolean
  focusLine: number | null
  onPickHighlight: (vids: number[], key: string | null) => void
  activeKey?: string | null
  nameOf: (vid: number) => string
  onPickNode?: (vid: number) => void
}

const LOWER_LABEL: Record<LowerTab, string> = {
  detail: '详情',
  community: '社区',
  flow: '执行流',
  path: '学习路径',
  qa: '问答',
}

const tabStyle = (on: boolean) => ({
  padding: '3px 9px',
  borderRadius: 5,
  border: 'none',
  cursor: 'pointer' as const,
  fontSize: 11.5,
  background: on ? 'var(--accent-soft, #eff6ff)' : 'transparent',
  color: on ? 'var(--accent, #2563eb)' : 'var(--text-muted, #64748b)',
  fontWeight: on ? 600 : 400,
})

export default function RightSidebar({
  projectRef,
  node,
  source,
  sourceError,
  loading,
  focusLine,
  onPickHighlight,
  activeKey,
  nameOf,
  onPickNode,
}: Props) {
  const [lower, setLower] = useState<LowerTab>('detail')
  const [lowerCollapsed, setLowerCollapsed] = useState(false)

  /** 知识点 */
  const [concepts, setConcepts] = useState('')
  const [conceptBusy, setConceptBusy] = useState(false)
  const [conceptErr, setConceptErr] = useState('')

  useEffect(() => {
    setConcepts('')
    setConceptErr('')
    if (!node?.vid) return
    let alive = true
    personalApi
      .getConcepts(projectRef, node.vid)
      .then((r) => {
        if (alive) setConcepts(String(r.concepts || ''))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectRef, node?.vid])

  async function annotate() {
    if (!node?.vid) return
    setConceptBusy(true)
    setConceptErr('')
    try {
      const r = await personalApi.annotateConcepts(projectRef, node.vid)
      setConcepts(String(r.concepts || ''))
    } catch (e) {
      setConceptErr(String((e as Error)?.message || e))
    } finally {
      setConceptBusy(false)
    }
  }

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
      {/* ── 节点摘要（所有面板共用）── */}
      <div
        style={{
          padding: '8px 12px',
          flex: 'none',
          borderBottom: '1px solid var(--divider, #eef2f7)',
          background: 'var(--surface, #fcfdff)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: 9,
              flex: 'none',
              background: node?.kind ? kindColorOf(node.kind) : '#94a3b8',
            }}
          />
          <b style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {node?.qname && node.qname !== node.name ? node.qname : node?.name || '未选中节点'}
          </b>
          {node?.kind && (
            <span
              style={{
                fontSize: 10,
                padding: '1px 7px',
                borderRadius: 999,
                border: '1px solid var(--card-border, #c7d2fe)',
                color: 'var(--accent, #3730a3)',
                background: 'var(--accent-soft, #eef2ff)',
                flex: 'none',
              }}
            >
              {node.kind}
            </span>
          )}
        </div>
        {node?.rel_path && (
          <div
            style={{
              fontSize: 10.5,
              color: 'var(--text-faint, #94a3b8)',
              marginTop: 2,
              fontFamily: 'ui-monospace, monospace',
            }}
          >
            {node.rel_path}:{node.line}
          </div>
        )}
      </div>

      {/* ── 上下分栏（通用组件，direction=vertical）── */}
      <SplitPane
        direction="vertical"
        fixed="right"
        initial={220}
        min={90}
        breakpoint={0}
        collapsed={lowerCollapsed}
        collapsedSide="right"
      >
        {/* 上半：代码（唯一内容，⛔ 不需要 tab） */}
        <div style={{ minHeight: 0, display: 'flex', flexDirection: 'column', width: '100%' }}>
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
            {loading ? (
                <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted, #94a3b8)' }}>正在读取…</div>
              ) : sourceError ? (
                <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted, #94a3b8)' }}>{sourceError}</div>
              ) : source ? (
                <CodeViewer text={source.text} lang={source.lang} focus={focusLine} />
              ) : (
                <div
                  style={{
                    padding: 20,
                    fontSize: 12,
                    color: 'var(--text-faint, #cbd5e1)',
                    textAlign: 'center',
                    lineHeight: 2,
                  }}
                >
                  在左侧目录选一个文件
                  <br />
                  <span style={{ fontSize: 11 }}>或从图谱里点节点，会自动定位到它所在行</span>
                </div>
            )}
          </div>
        </div>

        {/* 下半：知识点 / 社区 / 执行流 / 问答 */}
        <div style={{ minHeight: 0, display: 'flex', flexDirection: 'column', width: '100%' }}>
          <div
            style={{
              height: 30,
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
              padding: '0 8px',
              borderBottom: '1px solid var(--divider, #eef2f7)',
            }}
          >
            {(Object.keys(LOWER_LABEL) as LowerTab[]).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setLower(k)
                  setLowerCollapsed(false)
                }}
                style={tabStyle(lower === k)}
              >
                {LOWER_LABEL[k]}
              </button>
            ))}
            <span style={{ flex: 1 }} />
            <button
              type="button"
              onClick={() => setLowerCollapsed((v) => !v)}
              title={lowerCollapsed ? '展开' : '收起'}
              style={{
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                color: 'var(--text-faint, #cbd5e1)',
                fontSize: 10,
                padding: '2px 4px',
              }}
            >
              {lowerCollapsed ? '▸' : '▾'}
            </button>
          </div>

          {!lowerCollapsed && (
            <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
              {lower === 'detail' ? (
                <div style={{ padding: '10px 12px', fontSize: 12, lineHeight: 1.9 }}>
                  {!node ? (
                    <div style={{ fontSize: 11.5, color: 'var(--text-faint, #cbd5e1)' }}>
                      在图谱里点一个节点，这里显示它的完整信息
                    </div>
                  ) : (
                    <>
                      <DetailRow label="名称" value={node.qname && node.qname !== node.name ? node.qname : node.name} mono />
                      <DetailRow label="类型" value={node.kind} />
                      <DetailRow
                        label="位置"
                        value={
                          node.rel_path
                            ? `${node.rel_path}:${node.line}${node.line_end ? `-${node.line_end}` : ''}`
                            : '—'
                        }
                        mono
                      />
                      <DetailRow label="语言" value={node.lang || '—'} />
                      {node.signature && (
                        <DetailRow label="签名" value={node.signature} mono wrap />
                      )}
                      <DetailRow label="来源" value={node.origin === 'manual' ? '手动添加' : '解析生成'} />
                      {node.patched && <DetailRow label="标记" value="已被修改" />}
                      <DetailRow label="标识" value={`vid ${node.vid}`} mono />
                      {node.blob_url && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(node.blob_url || '')
                            }}
                            style={{
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--accent, #2563eb)',
                              fontSize: 11,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            复制永久链接
                          </button>
                        </div>
                      )}

                      {/* ── 知识点（属于节点属性，和上面几行同类）── */}
                      <div
                        style={{
                          marginTop: 8,
                          paddingTop: 8,
                          borderTop: '1px dashed var(--divider, #eef2f7)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 11, color: 'var(--text-faint, #94a3b8)' }}>
                            知识点
                          </span>
                          <button
                            type="button"
                            disabled={conceptBusy || !node?.vid}
                            onClick={() => void annotate()}
                            style={{
                              marginLeft: 'auto',
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--accent, #2563eb)',
                              fontSize: 10.5,
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            {conceptBusy ? '标注中…' : concepts ? '重新标注' : '标注'}
                          </button>
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            lineHeight: 1.8,
                            marginTop: 3,
                            color: concepts ? 'var(--text, #1f2937)' : 'var(--text-faint, #cbd5e1)',
                            wordBreak: 'break-word',
                          }}
                        >
                          {concepts || '（未标注 —— 点右上「标注」让 AI 读一遍代码）'}
                        </div>
                        {conceptErr && (
                          <div style={{ fontSize: 11, color: 'var(--err, #ef4444)', marginTop: 4 }}>
                            {conceptErr}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              ) : lower === 'community' ? (
                <div style={{ padding: 8 }}>
                  <CommunityPanel projectRef={projectRef} onPick={onPickHighlight} activeKey={activeKey} />
                </div>
              ) : lower === 'flow' ? (
                <div style={{ padding: 8 }}>
                  <FlowPanel
                    projectRef={projectRef}
                    vid={node?.vid ?? null}
                    nameOf={nameOf}
                    onPick={onPickHighlight}
                    activeKey={activeKey}
                  />
                </div>
              ) : lower === 'path' ? (
                <div style={{ padding: 10 }}>
                  <LearningPathPanel
                    projectRef={projectRef}
                    selectedVid={node?.vid ?? null}
                    onPick={(vid) => onPickNode?.(vid)}
                  />
                </div>
              ) : (
                <QaPanel projectRef={projectRef} vid={node?.vid ?? null} name={node?.name} />
              )}
            </div>
          )}
        </div>
      </SplitPane>
    </div>
  )
}

/** 节点类型色（与图谱一致） */
function kindColorOf(kind: string): string {
  const m: Record<string, string> = {
    file: '#3b82f6',
    dir: '#94a3b8',
    class: '#a855f7',
    function: '#f97316',
    method: '#f59e0b',
    type: '#22c55e',
    variable: '#0ea5e9',
    manual: '#64748b',
  }
  return m[kind] || '#94a3b8'
}

/** 详情里的一行：标签 + 值（长文本可换行） */
function DetailRow({
  label,
  value,
  mono,
  wrap,
}: {
  label: string
  value: string
  mono?: boolean
  wrap?: boolean
}) {
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '2px 0' }}>
      <span style={{ width: 44, flex: 'none', fontSize: 11, color: 'var(--text-faint, #94a3b8)' }}>
        {label}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 11.5,
          wordBreak: wrap ? 'break-word' : 'normal',
          overflowWrap: wrap ? 'anywhere' : 'normal',
          whiteSpace: wrap ? 'pre-wrap' : 'nowrap',
          overflow: wrap ? 'visible' : 'hidden',
          textOverflow: 'ellipsis',
          fontFamily: mono ? 'ui-monospace, monospace' : undefined,
        }}
        title={value}
      >
        {value}
      </span>
    </div>
  )
}
