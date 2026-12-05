import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChevronUp, ChevronDown } from 'lucide-react'
import type { Note } from '../../api/types'
import type { GraphNode } from '../../lib/mergeGraph'
import { useDeleteNote } from '../../query/notes'
import { openTab } from '../../lib/tabBus'

import { errorMessage } from '../../api/errors'
import { personalApi } from '../../api/personal'
import ConfirmDialog from '../../components/ui/ConfirmDialog'
import NoteSection from '../notes/NoteSection'
import NodeHeading from './NodeHeading'
import ReferencePicker from '../notes/ReferencePicker'
import { cardId } from '../../api/code'

// ★★ 节点类型配色（* 与 `GraphCanvas` 完全同一套 —— 头部圆点必须和图谱节点同色）⚠
import { kindColor, kindKnown, kindLabel } from '../../lib/kindLabel'

// ★ 颜色统一来自 lib/kindLabel（⛔ 不在组件里另写一份）

/**
 * ★ 节点面板（`F2` · D92）——* 双栏的右栏
 *
 * ## 职责
 *
 * | 块 | 内容 |
 * |---|---|
 * | ① | 节点信息（名称 / qname / 文件:行 / 类型 / 语言） |
 * | ② | **笔记区**（`NoteSection`：按 kind 分组） |
 * | ③ | 新建 / 编辑 ⇒ 跳**独立页面**（`/notes/new` · `/notes/:id/edit`） |
 * | ④ | 删除确认（`ConfirmDialog` + `B210` 文案） |
 *
 * ⚠★ 删除文案是**硬约束**（`D92`⑤ / `B210` / `D86③）：
 *   「删除后可从回收站恢复」——* ⛔ **不得**向用户承诺「彻底删除」⚠
 *   （* 个人版没有管理员，也没有回收站）⚠
 */
interface NodePanelProps {
  projectRef: string
  node: GraphNode | null
  /** 是否可写（个人版恒为 true，没有身份判断） |
   *  ⚠ 作者本人另算（`NoteSection` 里按 `created_by` 判）✅ */
  canWrite: boolean
  /** 当前登录用户名（判断"是不是我写的"） */
  /** ★★ `D106`：这个节点在学习路径里的序号（* null = 不在路径里）⚠ */
  inPathOrdinal?: number | null
  /** ★★ `D106`：能不能改学习路径（* owner ∨ 协作者）⚠ */
  canEditPath?: boolean
  /** ★ 移动端：* 不画自己的卡片（* 由外层写作区统一提供背景/边框）⚠ */
  flat?: boolean
  /** ★ 代码工作区顶部已经显示同一份节点头部 ⇒ 这里传 true，避免重复 */
  hideInfo?: boolean
  /** ★★ `D106`：加入路径 */
  onAddToPath?: () => void
  /** ★★ `D106`：从路径移除 */
  onRemoveFromPath?: () => void
}

/** ★ SPA 的 basename（`/app`）—— * 与 `main.tsx` 的 BrowserRouter 同源 ⚠ */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, '')

/**
 * ★ 当前位置的**路由相对路径**（`from=` 用）⚠
 *
 * ```
 * ⚠ `location.pathname` 含 `/app`，直接拿去 navigate 会叠成 `/app/app/…`
 *   ⇒ 路由匹配不到 ⇒ 掉回首页（所有者实测踩到）⚠
 * ```
 */
function fromHere(): string {
  const path = location.pathname.startsWith(BASE)
    ? location.pathname.slice(BASE.length) || '/'
    : location.pathname
  return `${path}${location.search}`
}


export default function NodePanel({
  projectRef,
  node,
  canWrite,
  inPathOrdinal,
  canEditPath,
  onAddToPath,
  onRemoveFromPath,
  flat,
  hideInfo,
}: NodePanelProps) {
  const navigate = useNavigate()
  /** ★ 参见选卡（D139） */
  const [pickerCard, setPickerCard] = useState<string | null>(null)
  // ★★ 节点信息区可**收起**（* 给下面写作腾位置）⚠
  // ★ 知识点标注（Code.concepts，最多约100字）
  const [concepts, setConcepts] = useState('')
  const [conceptBusy, setConceptBusy] = useState(false)
  const [conceptErr, setConceptErr] = useState('')
  useEffect(() => {
    setConcepts(''); setConceptErr('')
    if (!node?.vid) return
    let alive = true
    personalApi.getConcepts(projectRef, node.vid)
      .then((r) => { if (alive) setConcepts(String(r.concepts || '')) })
      .catch(() => { /* 未标注或后端未就绪，静默 */ })
    return () => { alive = false }
  }, [projectRef, node?.vid])

  const [infoOpen, setInfoOpen] = useState(true)
  const [pendingDelete, setPendingDelete] = useState<Note | null>(null)
  const [delErr, setDelErr] = useState('')
  // ★★ 结构体/类的字段（`HAS_PROPERTY` 那种信息）—— 只在这里显示，⛔ 不进图
  const [fields, setFields] = useState<{ name: string; type_text: string; line: number }[]>([])
  const [fieldsOpen, setFieldsOpen] = useState(true)

  useEffect(() => {
    const kind = node?.kind || ''
    if (!node || !['struct', 'union', 'class', 'interface', 'record', 'type'].includes(kind)) {
      setFields([])
      return
    }
    // ★★ 字段列表目前只有个人版有存储（`node_field` 表）⚠
    //   网页版的图库里没有这张表 ⇒ ⛔ 不要发无效请求（会走错传输层，控制台报错）
    //   （要补网页版：需要一次迁移 + writer 落库 + 端点，见 docs/backend-decisions.md）
    let alive = true
    void personalApi
      .nodeFields(projectRef, node.vid)
      .then((items) => {
        if (alive) setFields(items)
      })
      .catch(() => {
        if (alive) setFields([])
      })
    return () => {
      alive = false
    }
  }, [node?.vid, node?.kind, projectRef])

  const del = useDeleteNote(projectRef, node?.vid ?? 0)

  if (!node) {
    return (
      <div
        className="flex items-center justify-center"
        style={{ flex: 1, minHeight: 320, padding: 24 }}
      >
        <div className="faint" style={{ fontSize: 13 }}>
          从左边选一个节点，看别人在这里写了什么 —— 或者写下你自己的。
        </div>
      </div>
    )
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    setDelErr('')
    try {
      await del.mutateAsync(pendingDelete.ref)
      setPendingDelete(null)
    } catch (e) {
      setDelErr(errorMessage(e))
    }
  }

  // ★ 节点类型色（* 圆点 / 徽章共用）⚠
  const kc = kindColor(node.kind)

  return (
    // ★★★ **整块一张卡**（* 所有者：「文件信息卡片不要与下面的写作区分离了，
    //   看起来怪怪的」）——* 照原型 `.code-panel`：* 头部 + 正文，* 中间一条分隔线 ⚠
    //   · · ★ `flat` = 移动端：* 卡片样式交给外层（* 抓手与外层同背景 ⇒ 一体）✅
    <div
      className={flat ? undefined : 'card'}
      style={{
        flex: 1,
        minHeight: 0,
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        padding: 0,
        overflow: 'hidden',
      }}
    >
      {/* ① 节点信息：代码工作区顶部已经显示同一份 ⇒ hideInfo 时整块不渲染 */}
      {!hideInfo && (
        <>
        {/* ① 节点信息：* 展开=整张卡片；**收起=整个卡片消失**，只留一颗小胶囊 ✅ */}
        {!infoOpen && (
          // ★★★ 折叠后**单独占一行工具条**（* 左侧「节点信息」胶囊、* 右侧留给全屏按钮）——
          //   · · 所有者：「折叠后，写作按钮，全屏按钮，以及折叠的胶囊按钮全部挤在一起了，
          //     不好点击了」⚠
          //   · · ⛔ 不再 absolute 浮在笔记区标题上 ⇒* 三者互不重叠 ✅
          <div
            style={{
              height: 40,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              paddingRight: 42, // 给右上角全屏按钮（30×30 + 6 边距）留位
              paddingLeft: 2,
            }}
          >
            <button
              type="button"
              onClick={() => setInfoOpen(true)}
              title="展开节点信息"
              style={{
                padding: '3px 11px',
                borderRadius: 999,
                fontSize: 11.5,
                color: 'var(--text-sub)',
                background: 'var(--card)',
                border: '1px solid var(--card-border)',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <ChevronDown size={12} />
              节点信息
            </button>
          </div>
        )}
        {infoOpen && (
        <div
          style={{
            padding: '12px 14px',
            flexShrink: 0,
            borderBottom: '1px solid var(--card-border)',
          }}
        >
          {/* ★★ 名称行与路径行统一由 NodeHeading 渲染（与代码工作区共用同一份） */}
          <NodeHeading
            node={node}
            trailing={
              <button
                type="button"
                onClick={() => setInfoOpen((v) => !v)}
                title={infoOpen ? '收起节点信息' : '展开节点信息'}
                aria-label={infoOpen ? '收起节点信息' : '展开节点信息'}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  color: 'var(--text-sub)',
                }}
              >
                {infoOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
            }
          />
          {infoOpen && (
          <>
          {/* ★★ 函数签名 —— 读源码时最想知道"它要什么参数、返回什么" ⚠
              （解析时顺手取的，⛔ 不存在于源码外的地方） */}
          {node.signature && node.signature !== node.name && (
            <div
              className="mono faint"
              style={{
                fontSize: 11,
                marginTop: 6,
                lineHeight: 1.6,
                wordBreak: 'break-word',
                borderLeft: '2px solid var(--card-border)',
                paddingLeft: 6,
              }}
            >
              {node.signature}
            </div>
          )}
          {/* ★ 字段列表：读源码时"这个结构体里有什么"比"它叫什么"更常被问 */}
          {fields.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                onClick={() => setFieldsOpen((v) => !v)}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  fontSize: 11,
                  color: 'var(--text-faint)',
                }}
              >
                {fieldsOpen ? '▾' : '▸'} 字段 {fields.length} 个
              </button>
              {fieldsOpen && (
                <div className="mono" style={{ fontSize: 11, lineHeight: 1.9, marginTop: 2 }}>
                  {fields.slice(0, 40).map((f) => (
                    <div key={`${f.name}-${f.line}`} style={{ display: 'flex', gap: 6 }}>
                      <span style={{ color: 'var(--text-faint)', minWidth: 34, textAlign: 'right' }}>
                        {f.line}
                      </span>
                      <span style={{ color: 'var(--text-main)' }}>{f.name}</span>
                      {f.type_text && <span style={{ color: 'var(--text-faint)' }}>{f.type_text}</span>}
                    </div>
                  ))}
                  {fields.length > 40 && (
                    <div className="faint" style={{ paddingLeft: 40 }}>
                      … 还有 {fields.length - 40} 个
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {node.qname && node.qname !== node.name && (
            <div
              className="mono faint"
              style={{
                fontSize: 11,
                marginTop: 6,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {node.qname}
            </div>
          )}
          <div
            className="mono faint"
            style={{
              fontSize: 11,
              marginTop: 2,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {node.rel_path}:{node.line}
            <span style={{ opacity: 0.55 }}> · {node.lang}</span>
          </div>
          {/* ★★ `D106`：学习路径入口（* 作者才能改；* 在路径里显示序号）⚠ */}
          {canEditPath && (
            <div
              style={{
                marginTop: 10,
                paddingTop: 8,
                borderTop: '1px dashed var(--card-border)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              {inPathOrdinal != null ? (
                <>
                  <span className="tag" style={{ fontSize: 10.5 }}>
                    学习路径第 {inPathOrdinal + 1} 个
                  </span>
                  <button
                    type="button"
                    className="faint"
                    style={{ fontSize: 11.5, cursor: 'pointer', background: 'none', border: 'none' }}
                    onClick={onRemoveFromPath}
                  >
                    从路径移除
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  style={{
                    fontSize: 11.5,
                    cursor: 'pointer',
                    color: 'var(--accent)',
                    background: 'none',
                    border: 'none',
                    padding: 0,
                  }}
                  onClick={onAddToPath}
                >
                  + 加入学习路径
                </button>
              )}
            </div>
          )}
          </>
          )}
        </div>
        )}
        </>
      )}
      {/* ★ 知识点标注（不依赖 hideInfo —— 代码工作区顶部不显示这一块） */}
      {node?.vid ? (
        <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--divider, #333)', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 11, color: 'var(--text-faint, #888)' }}>知识点</span>
            {!concepts && !conceptBusy && (
              <button
                style={{ fontSize: 11, cursor: 'pointer', marginLeft: 'auto' }}
                disabled={conceptBusy}
                onClick={async () => {
                  setConceptBusy(true); setConceptErr('')
                  try {
                    const r = await personalApi.annotateConcepts(projectRef, node.vid)
                    setConcepts(String(r.concepts || ''))
                  } catch (e) {
                    setConceptErr(String((e as Error)?.message || e))
                  } finally { setConceptBusy(false) }
                }}
              >{conceptBusy ? '标注中…' : '标注'}</button>
            )}
            {concepts && (
              <button
                style={{ fontSize: 11, cursor: 'pointer', marginLeft: 'auto' }}
                onClick={async () => {
                  setConceptBusy(true); setConceptErr('')
                  try {
                    const r = await personalApi.annotateConcepts(projectRef, node.vid)
                    setConcepts(String(r.concepts || ''))
                  } catch (e) {
                    setConceptErr(String((e as Error)?.message || e))
                  } finally { setConceptBusy(false) }
                }}
              >{conceptBusy ? '重新标注…' : '重新标注'}</button>
            )}
          </div>
          {concepts && (
            <div style={{ fontSize: 12, marginTop: 4, lineHeight: 1.6 }}>{concepts}</div>
          )}
          {conceptErr && (
            <div style={{ fontSize: 11, color: '#ef4444', marginTop: 4 }}>{conceptErr}</div>
          )}
        </div>
      ) : null}


      {/* ② 笔记区：* 吃掉剩余高度，* 内容多了在自己内部滚（* 不把整页撑高）⚠ */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '12px 14px' }}>
        <NoteSection
          projectRef={projectRef}
          nodeId={node.vid}
          canWrite={canWrite}
          onOpenNote={() => {
            /* ★★ `F3`：点卡片进**阅读页**（NoteCard 内部 navigate）——
               这里不需要再做跳转，⛔ 不留空转的入口 ✅ */
          }}
          /* ★ 笔记的新建 / 编辑 / 深入都有自己的真实路由 */
          onCreateNote={() =>
            navigate(
              `/p/${encodeURIComponent(projectRef)}/notes/new?node=${node.vid}` +
                `&from=${encodeURIComponent(fromHere())}`,
            )
          }
          onEditNote={(n) => {
            const path = `/p/${encodeURIComponent(projectRef)}/notes/${n.ref}/edit`
            openTab(path, n.title || '编辑笔记')
            navigate(`${path}?from=${encodeURIComponent(fromHere())}`)
          }}
          onDeleteNote={setPendingDelete}
          /* ★ 深入：新开空白编辑页，挂成这篇文章的子代 */
          onDeriveNote={(n) =>
            navigate(
              `/p/${encodeURIComponent(projectRef)}/notes/new?node=${node.vid}` +
                `&parent=${encodeURIComponent(n.card_id || cardId(projectRef, n.ref))}` +
                `&from=${encodeURIComponent(fromHere())}`,
            )
          }
          /* ★ 参见：打开跨项目搜索，只挑**已写好**的卡挂引用（⛔ 不新建） */
          onSeeAlsoNote={(n) => setPickerCard(n.card_id || cardId(projectRef, n.ref))}
          /* ★ 链：打开这个节点挂载的白板并聚焦那张卡（白板 = 特殊笔记，真实路由） */
          onSeeChainNote={(n) =>
            navigate(
              `/p/${encodeURIComponent(projectRef)}/board/${node.vid}` +
                `?node=${node.vid}&focus=${encodeURIComponent(n.card_id || cardId(projectRef, n.ref))}`,
            )
          }
        />
      </div>

      {/* ③ 编辑器（只承担「新建 / 编辑」—— 阅读与互动在 NotePage） */}


      {/* ④ 删除确认 */}
      <ConfirmDialog
        open={!!pendingDelete}
        title="删除笔记"
        danger
        loading={del.isPending}
        error={delErr}
        confirmText="删除"
        message={
          pendingDelete
            ? `删除「${pendingDelete.title || '（无标题）'}」？\n删除后不可恢复。`
            : ''
        }
        onConfirm={confirmDelete}
        onCancel={() => {
          setPendingDelete(null)
          setDelErr('')
        }}
      />
      {pickerCard && (
        <ReferencePicker
          currentCardId={pickerCard}
          onClose={() => setPickerCard(null)}
        />
      )}
    </div>
  )
}
