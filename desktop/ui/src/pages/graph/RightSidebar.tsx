/**
 * 右栏：上下分栏（复用通用 SplitPane，⛔ 不自己写拖动）。
 *
 *   上 = 代码（你正在读的东西）
 *   下 = 关于当前节点的信息（知识点 / 社区 / 执行流 / 学习路径 / 问答）
 */
import { useEffect, useState } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { personalApi } from '../../api/personal'
import { useAiChat } from '../../lib/useAiChat'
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

  /** AI 出题：点过才有 vid（null = 还没出过题） */
  const [quizVid, setQuizVid] = useState<number | null>(null)
  const quiz = useAiChat(projectRef, quizVid, 'challenge', false)
  const quizText = (() => {
    const last = quiz.items.length ? quiz.items[quiz.items.length - 1] : null
    if (!last) return ''
    return String(
      (last as { answer?: string; text?: string }).answer ??
        (last as { text?: string }).text ??
        '',
    )
  })()

  /** 知识点 */
  const [concepts, setConcepts] = useState('')
  const [conceptBusy, setConceptBusy] = useState(false)
  const [conceptErr, setConceptErr] = useState('')

  useEffect(() => {
    setConcepts('')
    setConceptErr('')
    setQuizVid(null)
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
                <div style={{ padding: '8px 12px 12px' }}>
                  {!node ? (
                    <div style={{ fontSize: 11.5, color: 'var(--text-faint, #cbd5e1)', lineHeight: 2 }}>
                      在图谱里点一个节点
                      <br />
                      这里显示它的完整信息
                    </div>
                  ) : (
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr>
                          <th
                            align="left"
                            style={{
                              padding: '2px 8px 6px 0',
                              fontWeight: 600,
                              fontSize: 11,
                              color: 'var(--text-sub, #475569)',
                              width: 68,
                            }}
                          >
                            Key
                          </th>
                          <th
                            align="left"
                            style={{
                              padding: '2px 8px 6px 0',
                              fontWeight: 600,
                              fontSize: 11,
                              color: 'var(--text-sub, #475569)',
                            }}
                          >
                            Value
                          </th>
                          <th style={{ width: 22 }} />
                        </tr>
                      </thead>
                      <tbody>
                        {[
                          {
                            k: '名称',
                            v: node.qname && node.qname !== node.name ? node.qname : node.name,
                          },
                          { k: '类型', v: node.kind },
                          {
                            k: '位置',
                            v: node.rel_path
                              ? `${node.rel_path}:${node.line}${node.line_end ? `-${node.line_end}` : ''}`
                              : '—',
                          },
                          { k: '语言', v: node.lang || '—' },
                          ...(node.signature ? [{ k: '签名', v: node.signature }] : []),
                          { k: '来源', v: node.origin === 'manual' ? '手动添加' : '解析生成' },
                          ...(node.patched ? [{ k: '状态', v: '已被修改' }] : []),
                          { k: 'id', v: String(node.vid) },
                        ].map((r) => (
                          <tr
                            key={r.k}
                            style={{ borderTop: '1px solid var(--divider, #eef2f7)' }}
                          >
                            <td
                              style={{
                                padding: '6px 8px 6px 0',
                                fontWeight: 600,
                                color: 'var(--text, #1f2937)',
                                verticalAlign: 'top',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {r.k}
                            </td>
                            <td
                              style={{
                                padding: '6px 8px 6px 0',
                                color: 'var(--text, #1f2937)',
                                verticalAlign: 'top',
                                wordBreak: 'break-word',
                                lineHeight: 1.6,
                              }}
                            >
                              {r.v}
                            </td>
                            <td style={{ verticalAlign: 'top', paddingTop: 6 }}>
                              <CopyCell text={r.v} />
                            </td>
                          </tr>
                        ))}

                        {/* ── 知识点（值里有「标注」动作，所以单独一行）── */}
                        <tr style={{ borderTop: '1px solid var(--divider, #eef2f7)' }}>
                          <td
                            style={{
                              padding: '6px 8px 6px 0',
                              fontWeight: 600,
                              color: 'var(--text, #1f2937)',
                              verticalAlign: 'top',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            知识点
                          </td>
                          <td
                            style={{
                              padding: '6px 8px 6px 0',
                              verticalAlign: 'top',
                              wordBreak: 'break-word',
                              lineHeight: 1.6,
                              color: concepts
                                ? 'var(--text, #1f2937)'
                                : 'var(--text-faint, #cbd5e1)',
                            }}
                          >
                            {concepts || '（未标注）'}
                            {conceptErr && (
                              <div style={{ fontSize: 11, color: 'var(--err, #ef4444)', marginTop: 3 }}>
                                {conceptErr}
                              </div>
                            )}
                          </td>
                          <td style={{ verticalAlign: 'top', paddingTop: 6, whiteSpace: 'nowrap' }}>
                            <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                              <IconCell
                                title={concepts ? '重新标注' : '标注知识点'}
                                busy={conceptBusy}
                                disabled={!node.vid}
                                onClick={() => void annotate()}
                              />
                              {concepts ? <CopyCell text={concepts} /> : null}
                            </span>
                          </td>
                        </tr>

                        {/* ── AI 出题 ── */}
                        <tr style={{ borderTop: '1px solid var(--divider, #eef2f7)' }}>
                          <td
                            style={{
                              padding: '6px 8px 6px 0',
                              fontWeight: 600,
                              color: 'var(--text, #1f2937)',
                              verticalAlign: 'top',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            出题
                          </td>
                          <td
                            style={{
                              padding: '6px 8px 6px 0',
                              verticalAlign: 'top',
                              wordBreak: 'break-word',
                              lineHeight: 1.6,
                              whiteSpace: 'pre-wrap',
                              color: quizText
                                ? 'var(--text, #1f2937)'
                                : 'var(--text-faint, #cbd5e1)',
                            }}
                          >
                            {quiz.busy
                              ? '出题中…'
                              : quizText || '（未出题 —— 点右侧图标让 AI 针对这段代码提问）'}
                            {quiz.err && (
                              <div style={{ fontSize: 11, color: 'var(--err, #ef4444)', marginTop: 3 }}>
                                {quiz.err}
                              </div>
                            )}
                          </td>
                          <td style={{ verticalAlign: 'top', paddingTop: 6, whiteSpace: 'nowrap' }}>
                            <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                              <IconCell
                                title={quizText ? '换一批题目' : 'AI 出题'}
                                busy={quiz.busy}
                                disabled={!node.vid}
                                onClick={() => {
                                  if (quizVid !== node.vid) setQuizVid(node.vid)
                                  if (!quiz.busy) {
                                    void quiz.ask(
                                      '请按 system 的要求，对这个节点出题。',
                                      undefined,
                                      'questions',
                                    )
                                  }
                                }}
                              />
                              {quizText ? <CopyCell text={quizText} /> : null}
                            </span>
                          </td>
                        </tr>
                      </tbody>
                    </table>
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

/** 表格右侧的复制按钮：点一下复制，1.2s 内显示勾 */
function CopyCell({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      title={done ? '已复制' : '复制'}
      onClick={() => {
        void navigator.clipboard?.writeText(text)
        setDone(true)
        window.setTimeout(() => setDone(false), 1200)
      }}
      style={{
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        padding: 0,
        lineHeight: 0,
        color: done ? 'var(--accent, #2563eb)' : 'var(--text-faint, #cbd5e1)',
      }}
    >
      {done ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.8} />}
    </button>
  )
}

/** 表格里的图标按钮（标注用）：忙碌时转圈 */
function IconCell({
  title,
  busy,
  disabled,
  onClick,
}: {
  title: string
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      title={busy ? '标注中…' : title}
      disabled={disabled || busy}
      onClick={onClick}
      style={{
        border: 'none',
        background: 'transparent',
        cursor: disabled || busy ? 'default' : 'pointer',
        padding: 0,
        lineHeight: 0,
        color: busy ? 'var(--accent, #2563eb)' : 'var(--text-faint, #cbd5e1)',
      }}
    >
      <RefreshCw
        size={12}
        strokeWidth={1.8}
        className={busy ? 'animate-spin' : undefined}
      />
    </button>
  )
}
