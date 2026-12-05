import { Link, useNavigate } from 'react-router-dom'
import { GitBranch, Link2, Network, Pencil, Trash2 } from 'lucide-react'
import type { Note } from '../../api/types'
import { useUpdateNote } from '../../query/notes'
import { kindMeta } from '../../lib/kindMeta'
import { openTab } from '../../lib/tabBus'

/**
 * ★ 单篇笔记卡片（`F2` 建 · `F3` 改点击行为）
 *
 * ## ⚠★ `F3` 起的点击口径（* 与 F2 不同）
 *
 * | 动作 | 去哪 |
 * |---|---|
 * | ★ 点卡片 | ★★ **阅读页**（`/p/:ref/notes/:id`）——* 读评论、点赞、段评的地方 ✅ |
 * | ★ 点「编辑」 | 编辑器 Modal（* 顺手改一笔就走）✅ |
 *
 * ⚠ 为什么改：* F2 时「点开即编辑」是因为没有阅读页；* `F3` 阅读页出来后，
 *   * 「读」与「改」是两件事，* ⛔ 不该混同一个入口 ✅
 *
 * ## 三条显示口径
 *
 * | # | 口径 |
 * |---|---|
 * | ① | ★ 正文只显示**摘要**（前两行）—— 卡片不是阅读区 |
 * | ③ | ★ `state=hidden` ⇒ 显示「已被隐藏」徽标（只有 owner 看得到） |
 */
interface NoteCardProps {
  note: Note
  projectRef: string
  /** 当前用户能不能改它（作者 ∨ owner ∨ 协作者）—— 决定显不显示「编辑」 */
  canWrite: boolean
  onEdit: (note: Note) => void
  /** ★★ 删除（* 与编辑弹窗里的「删除」联动：* 同一个确认框、同一条软删路径）⚠ */
  onDelete?: (note: Note) => void
  /** ★ 深入：基于这篇继续写，新开一张空白笔记，挂成子代 */
  onDerive?: (note: Note) => void
  /** ★ 参见：引用另一张**已写好**的笔记 */
  onSeeAlso?: (note: Note) => void
  /** ★ 链：打开思考模式白板看父 / 子代 / 引用 */
  onSeeChain?: (note: Note) => void
}

/** ★ 摘要：取前两行非空内容，超过 160 字截断 */
function preview(body: string): string {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const text = lines.slice(0, 2).join(' ')
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

export default function NoteCard({
  note,
  projectRef,
  canWrite,
  onEdit,
  onDelete,
  onDerive,
  onSeeAlso,
  onSeeChain,
}: NoteCardProps) {
  const navigate = useNavigate()
  const meta = kindMeta(note.kind)
  const Icon = meta.icon
  const update = useUpdateNote(projectRef, note.ref, note.node_id)
  return (
    <div
      className="card w-full text-left"
      style={{ padding: '10px 12px', cursor: 'pointer', position: 'relative' }}
      onClick={() => {
        // ★ 点卡片时手里就有笔记标题 ⇒ 直接用它开标签，再导航（一步到位）
        const path = `/p/${encodeURIComponent(projectRef)}/notes/${note.ref}`
        openTab(path, note.title || '笔记')
        navigate(path)
      }}
      >
      <div className="flex items-center gap-2 flex-wrap">
        {/* ★★ 类型标签用**该 kind 的专属色**（* 文字 / 边框 / 淡底同色系）⚠ */}
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 3,
            fontSize: 10.5,
            lineHeight: '16px',
            padding: '1px 8px',
            borderRadius: 999,
            color: meta.color,
            border: `1px solid ${meta.color}66`,
            background: `${meta.color}1a`,
          }}
        >
          <Icon size={11} />
          {meta.label}
        </span>
        <span className="faint" style={{ fontSize: 11, marginLeft: 'auto' }}>
          {/* ★ 显示昵称（* 为空回落用户名），* 点名字进 TA 的空间（⛔ 不触发卡片跳转）⚠ */}
          {note.created_by_display || note.created_by || ''}{' '}
          · {note.created_at?.slice(0, 10)}
        </span>
      </div>
      <div style={{ fontSize: 13.5, marginTop: 6, fontWeight: 500 }}>
        {note.title || '（无标题）'}
        {note.origin === 'ai-draft' && (
          <span
            className="tag"
            style={{ marginLeft: 6, fontSize: 9.5, color: 'var(--accent)' }}
            title="AI 生成的草稿，尚未确认（不计入写作进度）"
          >
            AI
          </span>
        )}
      </div>
      {note.body && (
        <div className="faint" style={{ fontSize: 12, marginTop: 3, lineHeight: 1.6 }}>
          {preview(note.body)}
        </div>
      )}
      <div className="flex items-center gap-3 mt-2 faint" style={{ fontSize: 11 }}>
        {canWrite && (
          <div
            className="flex items-center gap-3"
            style={{ marginLeft: 'auto' }}
            onClick={(e) => e.stopPropagation()}
          >

            {onDerive && (
              <button
                type="button"
                className="flex items-center gap-1"
                style={{ color: 'var(--text-sub)', cursor: 'pointer' }}
                title="深入：在这篇基础上继续写，新开一张空白笔记，挂成它的子代"
                onClick={() => onDerive(note)}
              >
                <GitBranch size={11} />
                深入
              </button>
            )}

            {onSeeAlso && (
              <button
                type="button"
                className="flex items-center gap-1"
                style={{ color: 'var(--text-sub)', cursor: 'pointer' }}
                title="参见：引用另一张已经写好的笔记"
                onClick={() => onSeeAlso(note)}
              >
                <Link2 size={11} />
                参见
              </button>
            )}

            {onSeeChain && (
              <button
                type="button"
                className="flex items-center gap-1"
                style={{ color: 'var(--text-sub)', cursor: 'pointer' }}
                title="链：在思考模式白板里看父亲 / 子代 / 引用"
                onClick={() => onSeeChain(note)}
              >
                <Network size={11} />
                链
              </button>
            )}

            <button
              type="button"
              className="flex items-center gap-1"
              style={{ color: 'var(--text-sub)', cursor: 'pointer' }}
              onClick={() => {
                // ★★ 与弹窗里的删除**同一条路径**（* 父组件的确认框 + 软删）⚠
                onDelete?.(note)
              }}
            >
              <Trash2 size={11} />
              删除
            </button>

            <button
              type="button"
              className="flex items-center gap-1"
              style={{ color: 'var(--text-sub)', cursor: 'pointer' }}
              onClick={() => onEdit(note)}
            >
              <Pencil size={11} />
              编辑
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
