/**
 * 右栏：上下分栏（复用通用 SplitPane，⛔ 不自己写拖动）。
 *
 *   上 = 代码（你正在读的东西）
 *   下 = 关于当前节点的信息（知识点 / 学习路径 / 问答）
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { personalApi } from '../../api/personal'
  import { patchRibbon, clearRibbon, ribbonActions, subscribeRibbon } from '../../lib/ribbonBus'
  import { publishCaretStatus, clearCaretStatus } from '../../lib/statusBus'
import { useAiChat } from '../../lib/useAiChat'
import type { SourceFile } from '../../api/code'
import type { GraphNode } from '../../lib/mergeGraph'
import CodeViewer from '../code/CodeViewer'
  import { LANG_LABEL } from '../code/cmSetup'
  import { kindLabel } from '../../lib/kindLabel'
  import { readProjectWorkspace, writeProjectWorkspace } from '../../lib/workspaceState'
import NoteEditPage from '../notes/NoteEditPage'
  import ThinkingBoard from '../notes/ThinkingBoard'
  import CuratePanel from './CuratePanel'
  import { useNotes } from '../../query/notes'
import QaPanel from '../code/QaPanel'
import MarkdownText from '../../components/ui/MarkdownText'
  import EditorBreadcrumb, { type Crumb } from '../../components/layout/EditorBreadcrumb'
import LearningPathPanel from './LearningPathPanel'

export type LowerTab = 'detail' | 'path' | 'qa'

interface Props {
  projectRef: string
  node: GraphNode | null
  source: SourceFile | null
  sourceError: string
  loading: boolean
  focusLine: number | null
  onPickNode?: (vid: number) => void
  /** ★ 当前激活的仿写（null = 源码 tab）；空白文件，语言由文件名后缀决定 */
  imitation: { id: string; name: string; text: string; lang: string; nodeName: string; docVersion: number } | null
  onImitationChange: (text: string) => void
  /** ★ 顶部 tab 栏（源码 + 各仿写文件） */
  tabs: {
    id: string
    name: string
    closeable: boolean
    dirty: boolean
    /** ★ 关闭时做什么由 tab 自己带（仿写落盘 / 笔记落盘 / 源码收起） */
    onClose: () => void
  }[]
  activeTab: string
  onSelectTab: (id: string) => void
  onCloseTab: (id: string) => void
  /** ★ 保存失败的原因（空 = 正常） */
  saveError: string
  /** ★ 当前激活的笔记 tab（null = 不是笔记） */
  activeNote: { id: string; ref: string; nodeId: number; title: string } | null
  /** ★ 当前激活的白板 tab（null = 不是白板） */
  activeBoard: { id: string; boardId: string; nodeId: number; title: string; focus?: string } | null
  /** ★ 当前激活的源码 tab（null = 不是源码） */
  activeSource: { id: string; path: string; title: string; line?: number | null; nodeId?: number; sourceMode: 'node' | 'file' } | null
  /** ★ 节点源码右键“聚焦这个节点” */
  onFocusNode?: (vid: number) => void
    /** ★ 改图 tab */
    onCurateTitle?: (title: string) => void
    curateNodes?: GraphNode[]
    onCurateChanged?: () => void
    canReparse?: boolean
    curateBlank?: boolean
  /** ★ 笔记页把「关闭前落盘」函数交给容器 */
  registerNoteFlush?: (fn: (() => Promise<void>) | null) => void
  /** ★ 笔记页上报未保存状态 / 标题（tab 小黑点） */
  onNoteState?: (id: string, s: { dirty: boolean; title: string }) => void
}

/** ★ 只读源码里的 Markdown 文件用 Markdown 渲染；仿写文件不在这里判断。 */
function isMarkdownPath(path?: string): boolean {
  return /\.(md|markdown)$/i.test(String(path || '').split('?')[0])
}

const LOWER_LABEL: Record<LowerTab, string> = {
  detail: '详情',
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

/** ★ 全局 Panel 桥接组件：由 App 挂载一次，内容从 ref 读取，避免 JSX 重注册循环。 */
function PanelViewBridge() {
  useSyncExternalStore(subscribeRibbon, () => ribbonActions().panelVersion)
  const ref = ribbonActions().panelViewRef
  return <>{ref?.current ?? null}</>
}

export default function RightSidebar({
  projectRef,
  node,
  source,
  sourceError,
  loading,
  focusLine,
  onPickNode,
  imitation,
  onImitationChange,
  tabs,
  activeTab,
  onSelectTab,
  onCloseTab,
  saveError,
  activeNote,
  activeBoard,
  activeSource,
    onFocusNode,
      onCurateTitle,
      curateNodes,
      onCurateChanged,
      canReparse = true,
      curateBlank = false,
  registerNoteFlush,
  onNoteState,
}: Props) {
  const [lower, setLower] = useState<LowerTab>(() => {
    const saved = readProjectWorkspace(projectRef)?.lowerTab
    return saved === 'detail' || saved === 'path' || saved === 'qa' ? saved : 'detail'
  })
  const notesQ = useNotes(projectRef, { limit: 2000 })
    const panelCollapsed = useSyncExternalStore(subscribeRibbon, () => ribbonActions().panelCollapsed)

  // ★ 菜单栏「终端」：读取/切换底部 Panel 的 tab。
  useEffect(() => {
    writeProjectWorkspace(projectRef, { lowerTab: lower })
    patchRibbon({
      panelTab: lower,
      setPanelTab: (tab) => setLower(tab as LowerTab),
    })
    return () => clearRibbon(['panelTab', 'setPanelTab'])
  }, [lower, projectRef])


  /**
   * AI 出题：直接绑当前节点（选中节点常驻，⛔ 不需要 state + effect 那套异步，
   *   异步容易拿到旧 vid 发出空请求）。
   */
  const quiz = useAiChat(projectRef, node?.vid ?? null, 'challenge', false)
  // ★ QaItem 的答案字段是 `a`（不是 answer/text）
  //   ★★ 只保留 陷阱/优化/背景/简评 四类：模型爱在正文里写「我先读一下这个节点」
  //      「源码读取失败」「问题 1（…）」这类过程旁白，那些一律丢给读者看不见
  const quizRaw = quiz.items.length ? String(quiz.items[quiz.items.length - 1].a || '') : ''
  const liveQuiz = quizRaw ? extractQuizSections(quizRaw) : ''

  /** ★ 节点属性里存的出题结果（Code.quiz；空 = 没出过题） */
  const [savedQuiz, setSavedQuiz] = useState('')

  // 切节点 ⇒ 读已存的那份
  useEffect(() => {
    setSavedQuiz('')
    if (!node?.vid) return
    let alive = true
    personalApi
      .getQuiz(projectRef, node.vid)
      .then((r) => {
        if (alive) setSavedQuiz(String(r.quiz || ''))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectRef, node?.vid])

  // 出题完成 ⇒ 自动存进节点属性（⛔ 没出过题就保持空）
  useEffect(() => {
    if (quiz.busy || !liveQuiz || !node?.vid) return
    if (liveQuiz === savedQuiz) return
    void personalApi
      .saveQuiz(projectRef, node.vid, liveQuiz)
      .then(() => setSavedQuiz(liveQuiz))
      .catch(() => {})
  }, [quiz.busy, liveQuiz, node?.vid, savedQuiz, projectRef])

  /** 本次出题结果优先，其次读库里的 */
  const quizText = liveQuiz || savedQuiz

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

  const nodeLabel = node?.qname && node.qname !== node.name ? node.qname : node?.name || ''
    const sourceLanguage = LANG_LABEL[source?.lang || ''] || (source?.lang ? source.lang : '纯文本')
    const imitationLanguage = LANG_LABEL[imitation?.lang || ''] || (imitation?.lang ? imitation.lang : '纯文本')
    const sourceEncoding = (source?.encoding || 'utf-8').toUpperCase()
    const sourceEol = source?.text?.includes('\r\n') ? 'CRLF' : 'LF'
    const imitationEol = imitation?.text?.includes('\r\n') ? 'CRLF' : 'LF'

    const reportSourceCaret = useCallback((pos: { line: number; column: number }) => {
      publishCaretStatus({
        ...pos,
        language: sourceLanguage,
        encoding: sourceEncoding,
        eol: sourceEol,
        name: source?.path || '',
        owner: 'source',
      })
    }, [sourceLanguage, sourceEncoding, sourceEol, source?.path])

    const reportImitationCaret = useCallback((pos: { line: number; column: number }) => {
      publishCaretStatus({
        ...pos,
        language: imitationLanguage,
        encoding: 'UTF-8',
        eol: imitationEol,
        name: imitation?.name || '',
        owner: imitation ? `imitation:${imitation.id}` : 'imitation',
      })
    }, [imitationLanguage, imitationEol, imitation?.id, imitation?.name])

    // ★ 所有文件都关了 ⇒ 清掉编辑器状态；切 tab 时由新编辑器覆盖，不在这里清。
    const caretOwner = activeNote
      ? `note:${activeNote.id}`
      : imitation
        ? `imitation:${imitation.id}`
        : activeTab.startsWith('source:')
          ? 'source'
          : ''
    useEffect(() => {
      if (caretOwner) return
        clearCaretStatus()
    }, [caretOwner])

  const breadcrumbItems: Crumb[] = (() => {
    // ★ VSCode 口径：没有展示文件 ⇒ 没有 breadcrumb。
    if (!activeTab) return []
    if (activeNote) {
      return [
        { label: nodeLabel || '节点', title: node?.rel_path },
        { label: activeNote.title || activeNote.id, muted: false },
      ]
    }
      if (activeBoard) {
        return [
          { label: nodeLabel || '节点', title: node?.rel_path },
          { label: activeBoard.title || activeBoard.boardId, muted: false },
        ]
      }
    if (imitation) {
      return [
        { label: nodeLabel || imitation.nodeName || '节点', title: node?.rel_path },
        { label: imitation.name, mono: true, muted: false },
      ]
    }
    // ★ 源码面包屑只跟当前源码 tab 配对，不跟 node 走。
    if (!activeSource?.path) return []
    const path = activeSource.path.replace(/\\/g, '/').split('/').filter(Boolean)
    const items: Crumb[] = path.map((seg, i) => ({
      label: seg,
      title: path.slice(0, i + 1).join('/'),
      mono: true,
      muted: i < path.length - 1,
    }))
    const line = activeSource.line ?? focusLine
    if (line && line > 0) items.push({ label: `:${line}`, mono: true, muted: true })
    return items
  })()


    // ★★ 下半 panel 注册给全局 Workbench；状态仍由 RightSidebar 持有。
    const panelView: ReactNode = (
      <>
          {/* 下半：知识点 / 学习路径 / 问答 */}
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
                    if (panelCollapsed) ribbonActions().togglePanel?.()
                  }}
                  style={tabStyle(lower === k)}
                >
                  {LOWER_LABEL[k]}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              <button
                type="button"
                onClick={() => ribbonActions().togglePanel?.()}
                title={panelCollapsed ? '展开' : '收起'}
                style={{
                  border: 'none',
                  background: 'transparent',
                  cursor: 'pointer',
                  color: 'var(--text-faint, #cbd5e1)',
                  fontSize: 10,
                  padding: '2px 4px',
                }}
              >
                {panelCollapsed ? '▸' : '▾'}
              </button>
            </div>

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
                      <>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                        <tbody>
                          {[
                            {
                              k: '名称',
                              v: node.qname && node.qname !== node.name ? node.qname : node.name,
                            },
                            { k: '类型', v: kindLabel(node.kind) },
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
                            { k: '节点 ID', v: String(node.vid) },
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

                        </tbody>
                      </table>

                      {/* ── AI 出题：独立区块（⛔ 不放表格里，免得 Key 列吃掉宽度）── */}
                      <div
                        style={{
                          marginTop: 22,
                          paddingTop: 14,
                          borderTop: '1px solid var(--divider, #eef2f7)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10 }}>
                          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text, #1f2937)' }}>
                            出题
                          </span>
                          <span
                            style={{
                              marginLeft: 'auto',
                              display: 'inline-flex',
                              gap: 4,
                              alignItems: 'center',
                            }}
                          >
                            <IconCell
                              title={quizText ? '换一批题目' : 'AI 出题'}
                              busy={quiz.busy}
                              disabled={!node.vid}
                              onClick={() => {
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
                        </div>
                        <div
                          style={{
                            color: quizText ? 'var(--text, #1f2937)' : 'var(--text-faint, #cbd5e1)',
                          }}
                        >
                          {quiz.busy ? (
                            <span style={{ fontSize: 12.5 }}>出题中…</span>
                          ) : quizText ? (
                            <>
                              <MarkdownText text={quizText} loose />
                              {quiz.items.length > 0 &&
                                quiz.items[quiz.items.length - 1].truncated &&
                                !quiz.busy && (
                                  <div
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--text-faint, #94a3b8)',
                                      marginTop: 4,
                                    }}
                                  >
                                    （{quiz.items[quiz.items.length - 1].truncated}）
                                  </div>
                                  )}
                            </>
                          ) : (
                            <span style={{ fontSize: 12 }}>（未出题 —— 点右上角图标让 AI 针对这段代码提问）</span>
                          )}
                        </div>
                        {quiz.err && (
                          <div style={{ fontSize: 11, color: 'var(--err, #ef4444)', marginTop: 4 }}>
                            {quiz.err}
                          </div>
                        )}
                      </div>
                      </>

                    )}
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
              </div>
              </>
              )

      const panelViewRef = useRef<ReactNode>(null)
      panelViewRef.current = panelView

      useEffect(() => {
        patchRibbon({ panelView: <PanelViewBridge />, panelViewRef })
        return () => clearRibbon(['panelView', 'panelViewRef', 'panelVersion'])
      }, [])

      useEffect(() => {
        patchRibbon({ panelVersion: (ribbonActions().panelVersion ?? 0) + 1 })
      }, [panelView])

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
          <div style={{ minHeight: 0, display: 'flex', flexDirection: 'column', width: '100%' }}>
              {/* ★★ 顶部 tab 栏（VS Code 风格）：源码 + 各仿写文件 */}
              {tabs.length > 0 && (
                <div
                  style={{
                    flex: 'none',
                    display: 'flex',
                    alignItems: 'stretch',
                    height: 35,                       // ★ VSCode EDITOR_TAB_HEIGHT.normal = 35
                    background: 'var(--bg, #eef3f9)',
                    borderBottom: '1px solid var(--card-border, rgba(30,64,105,.1))',
                    overflowX: 'auto',
                    overflowY: 'hidden',
                  }}
                >
                  {tabs.map((t) => {
                    const on = t.id === activeTab
                    const dot = LANG_DOT[(t.name.split('.').pop() || '').toLowerCase()] || '#94a3b8'
                    return (
                      <div
                        key={t.id}
                        onClick={() => onSelectTab(t.id)}
                        title={t.name}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '0 8px 0 10px',        // ★ VSCode: padding-left 10px
                          maxWidth: 190,
                          fontSize: 13,                    // ★ VSCode 用 13px
                          cursor: 'pointer',
                          whiteSpace: 'nowrap',
                          color: on ? 'var(--text-main, #101d33)' : 'var(--text-sub, #57687f)',
                          // ★ 活动 tab 与编辑区同色；非活动透出栏底色（VSCode 无竖分隔线）
                          background: on ? '#fff' : 'transparent',
                          borderTop: on ? '1px solid var(--accent, #0891b2)' : '1px solid transparent',
                          borderBottom: on ? '1px solid #fff' : '1px solid transparent',
                        }}
                        onMouseEnter={(e) => {
                          if (!on) e.currentTarget.style.background = 'rgba(255,255,255,.55)'
                        }}
                        onMouseLeave={(e) => {
                          if (!on) e.currentTarget.style.background = 'transparent'
                        }}
                      >
                        <span
                          style={{
                            width: 8, height: 8, borderRadius: 2, flex: 'none',
                            background: dot, opacity: on ? 1 : 0.55,
                          }}
                        />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {t.name}
                        </span>
                        {/* ★ 未保存标记（和 VS Code 一样：● 表示还没写盘） */}
                        {t.dirty && (
                          <span
                            title="有未保存的修改（Ctrl+S 立即保存）"
                            style={{ flex: 'none', fontSize: 9, opacity: 0.75 }}
                          >
                            ●
                          </span>
                        )}
                        {t.closeable && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              onCloseTab(t.id)
                            }}
                            title="关闭"
                            style={{
                              border: 'none', background: 'transparent', cursor: 'pointer',
                              color: 'inherit', fontSize: 15, lineHeight: 1,
                              padding: '0 1px', marginLeft: 2,
                              opacity: on ? 0.45 : 0.2,
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.opacity = '0.9'
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.opacity = on ? '0.45' : '0.2'
                            }}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

                <EditorBreadcrumb items={breadcrumbItems} />

              {saveError && (
                <div
                  style={{
                    flex: 'none', padding: '3px 10px', fontSize: 11,
                    color: 'var(--err, #dc2626)',
                    background: 'rgba(220,38,38,.06)',
                    borderBottom: '1px solid rgba(220,38,38,.15)',
                  }}
                >
                  {saveError}
                </div>
              )}
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                }}
              >
                    {activeTab === 'curate' ? (
                      <CuratePanel
                        projectRef={projectRef}
                        nodes={curateNodes ?? []}
                        onClose={() => onCloseTab('curate')}
                        onChanged={() => onCurateChanged?.()}
                        canReparse={canReparse}
                        blank={curateBlank}
                        onTitleChange={onCurateTitle}
                      />
                    ) : activeBoard ? (
                        <ThinkingBoard
                          open
                          projectRef={projectRef}
                          nodeId={activeBoard.nodeId}
                          boardId={activeBoard.boardId}
                          notes={notesQ.data || []}
                          focusCardId={activeBoard.focus}
                          onClose={() => onCloseTab(activeBoard.id)}
                        />
                  ) : activeNote ? (
                  // ★ 笔记编辑页嵌入（和仿写一样在右栏里写，⛔ 不跳独立页面）
                  <NoteEditPage
                    key={activeNote.id}
                    projectRef={projectRef}
                    noteRef={activeNote.ref}
                    nodeId={activeNote.nodeId}
                    initialMode="edit"
                    // ★ 保存后的跳转在这里不生效（右栏没有可跳的页面）⇒ 忽略
                    onNavigate={() => undefined}
                    // ★ 关 tab 前先落盘（和仿写一致）
                    registerClose={registerNoteFlush}
                    onNoteState={
                      onNoteState
                        ? (s) => onNoteState(activeNote.id, s)
                        : undefined
                    }
                  />
                ) : imitation ? (
                  <CodeViewer key={`${imitation.id}:${imitation.docVersion}`}
                    text={imitation.text} lang={imitation.lang}
                    editable mountOnly onChange={onImitationChange}
                      onCaretChange={reportImitationCaret} />
                ) : activeTab === '' ? (
                  // ★ 所有 tab 都关了（包括源码）⇒ 空状态，⛔ 不要硬撑显示上次的源码
                  <div
                    style={{
                      padding: 20, fontSize: 12, textAlign: 'center',
                      color: 'var(--text-faint, #cbd5e1)', lineHeight: 2,
                    }}
                  >
                    没有打开的文件
                    <br />
                    <span style={{ fontSize: 11 }}>在左侧目录点一个文件，或从图谱里点节点</span>
                  </div>
                ) : loading ? (
                  <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted, #94a3b8)' }}>正在读取…</div>
                ) : sourceError ? (
                  <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted, #94a3b8)' }}>{sourceError}</div>
                ) : source?.kind === 'binary' ? (
                  // ★ 冻结快照里的二进制文件（图片 / 字体 / 非 UTF-8 源码）
                  <div style={{ padding: 16, fontSize: 12.5 }}>
                    <div className="faint" style={{ marginBottom: 10 }}>
                      {source.mime || '二进制文件'} · {(source.size / 1024).toFixed(1)} KB
                      <span style={{ marginLeft: 8 }}>（已冻结进快照）</span>
                    </div>
                    {source.mime?.startsWith('image/') && source.blob_b64 ? (
                      <img
                        src={`data:${source.mime};base64,${source.blob_b64}`}
                        alt={source.path}
                        style={{ maxWidth: '100%', borderRadius: 4 }}
                      />
                    ) : (
                      <div>这个文件不是文本，不能在这里显示内容。</div>
                    )}
                  </div>
                ) : source?.kind === 'skipped' ? (
                  <div style={{ padding: 20, fontSize: 12.5, color: 'var(--text-muted)' }}>
                    这个文件太大，没有收进源码快照（{source.skip_reason || 'too_large'}）。
                  </div>
                  ) : source && isMarkdownPath(activeSource?.path || source.path) ? (
                    <div
                      className="app-scroll"
                      style={{ height: '100%', overflowY: 'auto', padding: '14px 16px' }}
                    >
                      <MarkdownText text={source.text} loose />
                    </div>
                ) : source ? (
                  <CodeViewer text={source.text} lang={source.lang} focus={focusLine} onCaretChange={reportSourceCaret}
                    onFocusNode={activeSource?.sourceMode === 'node' && activeSource.nodeId && onFocusNode
                      ? () => onFocusNode(activeSource.nodeId!)
                      : undefined
                    } />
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

/** 出题允许出现的类别（与后端 QUESTIONS_SYSTEM 一一对应） */
const QUIZ_SECTIONS = ['陷阱', '优化', '背景', '简评']

/**
 * ★★ 从出题回答里**只抽出** 陷阱 / 优化 / 背景 / 简评 四类，其余全部丢弃。
 *
 * 模型常把执行过程写进正文（「我先读一下这个节点的代码」「源码读取失败」
 * 「改用方法节点试试」「问题 1（languages 参数的边界）」）——
 * 这些对读者毫无价值，渲染前就该滤掉（所有者：「只要把类别提取出来不就完了」）。
 *
 * 一个类别都识别不到时，退回原文（宁可看到杂的，也别显示空白）。
 */
function extractQuizSections(text: string): string {
  const clean = text.replace(/\*\*/g, '')
  // ★ 边界 = 四类之一 + 也要挡住「下一步：」「问题 N（…）」这类旧格式
  //   （组 1 为空表示「非允许类别」的边界，只用来截断，不输出）
  const re = new RegExp(
    `(${QUIZ_SECTIONS.join('|')}|下一步)[：:]|问题\\s*\\d+\\s*[（(：:]`,
    'g',
  )
  const marks: { name: string; start: number; end: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    marks.push({ name: m[1] || '', start: m.index, end: m.index + m[0].length })
  }
  if (!marks.some((x) => x.name)) return text.trim()
  const out: string[] = []
  for (let i = 0; i < marks.length; i += 1) {
    if (!QUIZ_SECTIONS.includes(marks[i].name)) continue
    const body = clean.slice(marks[i].end, marks[i + 1]?.start ?? clean.length).trim()
    if (!body) continue
    out.push(`**${marks[i].name}：** ${body}`)
  }
  return out.length ? out.join('\n\n') : text.trim()
}

/** ★ tab 上语言色点（按后缀；认不出用灰） */
const LANG_DOT: Record<string, string> = {
  py: '#3b82f6', ts: '#3178c6', tsx: '#3178c6', js: '#eab308', jsx: '#eab308',
  go: '#00add8', rs: '#dea584', java: '#b07219', c: '#555555', h: '#555555',
  cpp: '#f34b7d', cc: '#f34b7d', md: '#519aba', json: '#cbcb41',
  yml: '#cb171e', yaml: '#cb171e', html: '#e34c26', css: '#563d7c',
  sql: '#e38c00', sh: '#89e051',
}
