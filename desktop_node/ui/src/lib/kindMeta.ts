import {
  BookOpenCheck,
  CircleHelp,
  Lightbulb,
  ListChecks,
  Scale,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import type { NoteKind } from '../../../shared/contract'

/** 笔记五分类：标签 / 图标 / 说明 / 主题色的唯一出处 */
export const NOTE_KINDS: readonly NoteKind[] = ['flash', 'question', 'confuse', 'pitfall', 'summary']

export interface KindMeta {
  label: string
  icon: LucideIcon
  hint: string
  color: string
}

export const KIND_META: Record<NoteKind, KindMeta> = {
  flash: { label: '灵光一闪', icon: Lightbulb, hint: '突然明白的一件事', color: '#f59e0b' },
  question: { label: '质疑', icon: Scale, hint: '我觉得这里该那样写 —— 凭什么非要这样？', color: '#3b82f6' },
  confuse: { label: '困惑', icon: CircleHelp, hint: '这段在干什么 —— 暂时看不懂', color: '#a855f7' },
  pitfall: { label: '踩坑', icon: TriangleAlert, hint: '这里容易出错', color: '#ef4444' },
  summary: { label: '小结', icon: ListChecks, hint: '串起一片知识的总结', color: '#10b981' },
}

export function kindMeta(kind: string): KindMeta {
  return (
    KIND_META[kind as NoteKind] ?? {
      label: kind || '笔记',
      icon: BookOpenCheck,
      hint: '',
      color: '#94a3b8',
    }
  )
}

/** 节点类型（file / type / function）的标签与颜色 */
const NODE_KIND: Record<string, { label: string; color: string }> = {
  file: { label: 'file', color: '#0369a1' },
  type: { label: 'type', color: '#d97706' },
  function: { label: 'fn', color: '#166534' },
  dir: { label: 'dir', color: '#64748b' },
}

export function nodeKindMeta(kind?: string) {
  return NODE_KIND[kind || ''] ?? { label: kind || 'node', color: '#94a3b8' }
}
