import { Crepe, CrepeFeature } from '@milkdown/crepe'
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { EditorView } from '@codemirror/view'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Milkdown, MilkdownProvider, useEditor } from '@milkdown/react'
import { uploadConfig } from '@milkdown/kit/plugin/upload'
import { editorViewCtx } from '@milkdown/core'
import type { EditorView as PmEditorView } from '@milkdown/kit/prose/view'
// ★ 排版（标题字号 / 段落 / 列表 / 表格…）都在这份里，⚠ 少引它标题就全是同字号
import '@milkdown/crepe/theme/common/style.css'
import '@milkdown/crepe/theme/nord.css'
import '@milkdown/crepe/theme/frame.css'

/** ★ 暴露给外层的句柄（* 保存时读最新正文）⚠ */
export interface MilkdownEditorApi {
  getMarkdown: () => string
  /** 接受补全：把文本插入真实文档（唯一一次写正文） */
  insertText: (text: string) => void
  /** 输入法组合中禁止补全 */
  isComposing: () => boolean
  /** 当前光标行列（状态栏用） */
  getCaret: () => { line: number; column: number }
  /** 光标前的内容 + 整篇 + 是否在段落末尾（决定要不要请求补全） */
  getContext: () => {
    before: string
    /** 光标前的**全部**文字（换行后当前段落为空时用它兜底） */
    context: string
    doc: string
    atEnd: boolean
    ready: boolean
  }
}

/**
 * ★★ **行内补全（ghost text）**
 *
 * 补全文字不是 ProseMirror 状态，而是编辑区上方的普通 overlay。
 * ProseMirror 只管理真实正文；只有用户按 Tab 接受补全时，才 insertText 一次。
 */
/**
 * ★★ **Markdown 编辑器**（`D108` 第 ③ 步）⚠
 *
 * ## ★★ 与只读版的区别
 *
 * ```
 * MilkdownView（阅读页）  setReadonly(true)  ⇒ editable: () => false
 * MilkdownEditor（本组件）默认可编辑          ⇒ 工具栏 / 斜杠菜单都在
 * ```
 *
 * ## ★★ 谁能编辑
 *
 * ```
 * ⚠ 前端只是"少一次无用请求"——真正的闸门在后端 canWrite：
 *   · · NoteEditor 这个弹窗本来就只有作者打得开（NotePage 的入口带 canWrite）
 *   · · 后端 PATCH 照样校验权限 ⇒ 前端被绕过也改不了 ✅
 * ```
 *
 * ⚠ 序列化会改原文（`1)`→`1.`、`---`→`***`）⇒ 已做一次性迁移
 *   （`core/migrations/0049_editor_canonical.py`），* 之后保存不再变指纹 ✅
 */
/** ★★★ 代码块语言（* 按需动态加载，⛔ 不一次性打进主包）⚠ */
const CODE_LANGUAGES = [
  LanguageDescription.of({
    name: 'JavaScript',
    alias: ['js', 'jsx'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  }),
  LanguageDescription.of({
    name: 'TypeScript',
    alias: ['ts', 'tsx'],
    load: () =>
      import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true, jsx: true })),
  }),
  LanguageDescription.of({
    name: 'Python',
    alias: ['py'],
    load: () => import('@codemirror/lang-python').then((m) => m.python()),
  }),
  LanguageDescription.of({
    name: 'Java',
    load: () => import('@codemirror/lang-java').then((m) => m.java()),
  }),
  LanguageDescription.of({
    name: 'C++',
    alias: ['cpp', 'c'],
    load: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  }),
  LanguageDescription.of({
    name: 'Go',
    load: () => import('@codemirror/lang-go').then((m) => m.go()),
  }),
  LanguageDescription.of({
    name: 'Rust',
    load: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  }),
  LanguageDescription.of({
    name: 'SQL',
    load: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  }),
  LanguageDescription.of({
    name: 'HTML',
    alias: ['xml'],
    load: () => import('@codemirror/lang-html').then((m) => m.html()),
  }),
  LanguageDescription.of({
    name: 'CSS',
    load: () => import('@codemirror/lang-css').then((m) => m.css()),
  }),
  LanguageDescription.of({
    name: 'JSON',
    load: () => import('@codemirror/lang-json').then((m) => m.json()),
  }),
  LanguageDescription.of({
    name: 'YAML',
    alias: ['yml'],
    load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  }),
  LanguageDescription.of({
    name: 'Markdown',
    alias: ['md'],
    load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  }),
]

/**
 * ★★ **CodeMirror 外观**：透明底 + 站点配色（2026-10-24）⚠
 *
 * ⚠ Crepe 的默认 featureConfigs 里写死了 `theme: oneDark`
 *   ⇒ 代码块是深色底 + 紫色关键字，* 与阅读页完全不是一套 ⚠
 *   ⇒ 传入自己的 theme 顶掉它 ✅
 */
const CODE_THEME = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--code-text)' },
  '.cm-content': { caretColor: 'var(--text-main)' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--code-dim)',
    border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'rgba(77, 184, 214, 0.25)' },
})

/**
 * ★★ **CodeMirror 的配色**：接到站点 `--code-*` 变量上（2026-10-24）⚠
 *
 * ⚠ 不这么做的话 CM 会用自带高亮配色 —— 与阅读页（Prism）不一致 ⚠
 */
const CODE_HIGHLIGHT = syntaxHighlighting(
  HighlightStyle.define([
    {
      tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword],
      color: 'var(--code-key)',
      fontWeight: '600',
    },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-str)' },
    { tag: [tags.function(tags.variableName), tags.className, tags.typeName], color: 'var(--code-fn)' },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--code-com)', fontStyle: 'italic' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--code-num)' },
    { tag: [tags.propertyName, tags.attributeName, tags.variableName], color: 'var(--code-dec)' },
    { tag: [tags.operator, tags.punctuation, tags.bracket], color: 'var(--code-dim)' },
  ]),
)


export default function MilkdownEditor({
  initial,
  apiRef,
  onRejectUpload,
  onChange,
  onCaretMove,
  onUserActivity,
  onForceGhost,
  ghostText,
  onAcceptGhost,
  onDismissGhost,
  }: {
  initial: string
  apiRef: React.MutableRefObject<MilkdownEditorApi | null>
  onRejectUpload?: () => void
  onChange?: (markdown: string) => void
  onCaretMove?: () => void
  /** DOM 用户活动（打字 / 光标 / 输入法 / 粘贴）—— 补全调度只用这个 */
  onUserActivity?: () => void
  /** 主动触发补全：Ctrl/Cmd+Space */
  onForceGhost?: () => void
  /** 外部补全文字；只是 overlay，不进 ProseMirror 文档 */
  ghostText?: string
  onAcceptGhost?: () => void
  onDismissGhost?: () => void
}) {
  return (
    <MilkdownProvider>
      <Inner
        initial={initial}
        apiRef={apiRef}
        onRejectUpload={onRejectUpload}
        onChange={onChange}
        onCaretMove={onCaretMove}
        onUserActivity={onUserActivity}
        onForceGhost={onForceGhost}
        ghostText={ghostText}
        onAcceptGhost={onAcceptGhost}
        onDismissGhost={onDismissGhost}
      />
    </MilkdownProvider>
  )
}

function Inner({
  initial,
  apiRef,
  onRejectUpload,
  onChange,
  onCaretMove,
  onUserActivity,
  onForceGhost,
  ghostText,
  onAcceptGhost,
  onDismissGhost,
  }: {
  initial: string
  apiRef: React.MutableRefObject<MilkdownEditorApi | null>
  onRejectUpload?: () => void
  onChange?: (markdown: string) => void
  onCaretMove?: () => void
  onUserActivity?: () => void
  onForceGhost?: () => void
  ghostText?: string
  onAcceptGhost?: () => void
  onDismissGhost?: () => void
}) {
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onCaretMoveRef = useRef(onCaretMove)
  onCaretMoveRef.current = onCaretMove
  const onUserActivityRef = useRef(onUserActivity)
  onUserActivityRef.current = onUserActivity
  const onForceGhostRef = useRef(onForceGhost)
  onForceGhostRef.current = onForceGhost

  const viewRef = useRef<PmEditorView | null>(null)
  const composingRef = useRef(false)
  const hostRef = useRef<HTMLDivElement>(null)
  const [ghostPos, setGhostPos] = useState<{ left: number; top: number } | null>(null)

  const refreshGhostPos = useCallback(() => {
    if (!ghostText || !viewRef.current || !hostRef.current) {
      setGhostPos(null)
      return
    }
    try {
      const view = viewRef.current
      const { from } = view.state.selection
      const coords = view.coordsAtPos(from)
      const box = hostRef.current.getBoundingClientRect()
      setGhostPos({
        left: Math.max(0, coords.left - box.left),
        top: Math.max(0, coords.bottom - box.top),
      })
    } catch {
      setGhostPos(null)
    }
  }, [ghostText])

  useEffect(() => {
    refreshGhostPos()
    window.addEventListener('resize', refreshGhostPos)
    window.addEventListener('scroll', refreshGhostPos, true)
    return () => {
      window.removeEventListener('resize', refreshGhostPos)
      window.removeEventListener('scroll', refreshGhostPos, true)
    }
  }, [refreshGhostPos])

  useEditor(
    (root) => {
      const crepe = new Crepe({
        root,
        defaultValue: initial,
        features: {
          [CrepeFeature.BlockEdit]: false,
        },
        featureConfigs: {
          [CrepeFeature.Placeholder]: {
            text: '写点什么…',
            mode: 'doc',
          },
          [CrepeFeature.CodeMirror]: {
            languages: CODE_LANGUAGES,
            theme: CODE_THEME,
            extensions: [CODE_HIGHLIGHT],
          },
        },
      })

      crepe.editor.config((ctx) => {
        ctx.update(uploadConfig.key, (prev) => ({ ...prev, uploader: async () => [] }))
      })

      crepe.on((listener) => {
        listener.mounted(() => {
          viewRef.current = crepe.editor.action((ctx) => ctx.get(editorViewCtx))
          refreshGhostPos()
        })
        listener.markdownUpdated((_ctx, markdown) => {
          // 输入法组合中的中间态不回传；等 compositionend 后提交最终 markdown。
          if (composingRef.current) return
          onChangeRef.current?.(markdown)
        })
        listener.selectionUpdated(() => {
          onCaretMoveRef.current?.()
        })
      })

      apiRef.current = {
        getMarkdown: () => crepe.getMarkdown(),
        insertText: (text: string) => {
          const view = viewRef.current
          if (!view || !text) return
          view.dispatch(view.state.tr.insertText(text))
          view.focus()
        },
        isComposing: () => composingRef.current,
        getCaret: () => {
          const view = viewRef.current
          if (!view) return { line: 1, column: 1 }
          const { from } = view.state.selection
            const before = view.state.doc.textBetween(0, from, String.fromCharCode(10), ' ')
            const lines = before.split(String.fromCharCode(10))
          return { line: lines.length, column: (lines[lines.length - 1] || '').length + 1 }
        },
        getContext: () => {
          const view = viewRef.current
          if (!view) {
            return { before: '', context: '', doc: '', atEnd: false, ready: false }
          }
          const { $from, from } = view.state.selection
          const before = $from.parent.textBetween(0, $from.parentOffset, '\n', ' ')
          const context = view.state.doc.textBetween(0, from, '\n', ' ')
          return {
            before,
            context,
            doc: crepe.getMarkdown(),
            atEnd: $from.parentOffset >= $from.parent.content.size,
            ready: true,
          }
        },
      }

      return crepe.editor
    },
    [initial],
  )

  useEffect(() => () => {
    apiRef.current = null
    viewRef.current = null
  }, [])

  const guard = (e: React.DragEvent | React.ClipboardEvent) => {
    const files = 'dataTransfer' in e ? e.dataTransfer?.files : (e as React.ClipboardEvent).clipboardData?.files
    if (!files || !files.length) return
    const images = Array.from(files).filter((f) => f.type.startsWith('image/'))
    if (!images.length) return
    e.preventDefault()
    e.stopPropagation()
    onRejectUpload?.()
  }

  const onKeyDownCapture = (e: React.KeyboardEvent) => {
    // ★ VSCode 风格：Ctrl/Cmd+Space 主动触发补全；Ctrl/Cmd+Alt+Space 也兼容。
    if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
      e.preventDefault()
      e.stopPropagation()
      onForceGhostRef.current?.()
      return
    }
    // ★ 只有编辑区内部按键才算补全活动；Tab/Escape 下面单独处理。
    if (e.key !== 'Tab' && e.key !== 'Escape') onUserActivityRef.current?.()
    if (!ghostText || composingRef.current) return
    if (e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      onAcceptGhost?.()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onDismissGhost?.()
    }
  }

  return (
    <div
      ref={hostRef}
      className="milkdown-editor"
      style={{ position: 'relative' }}
      onDropCapture={(e) => { guard(e); onUserActivityRef.current?.() }}
      onPasteCapture={(e) => { guard(e); onUserActivityRef.current?.() }}
      onKeyDownCapture={onKeyDownCapture}
      onInputCapture={() => onUserActivityRef.current?.()}
      onMouseUpCapture={() => onUserActivityRef.current?.()}
      onCompositionStartCapture={() => {
        composingRef.current = true
        onUserActivityRef.current?.()
      }}
      onCompositionEndCapture={() => {
        composingRef.current = false
        onUserActivityRef.current?.()
        window.setTimeout(() => {
          onChangeRef.current?.(apiRef.current?.getMarkdown() ?? '')
        }, 0)
      }}
    >
      <Milkdown />
      {!!ghostText && ghostPos && (
        <div
          className="ai-ghost-overlay"
          style={{
            position: 'absolute',
            left: ghostPos.left,
            top: ghostPos.top,
            pointerEvents: 'none',
            userSelect: 'none',
            whiteSpace: 'pre',
            color: 'var(--text-faint, #9ca3af)',
            lineHeight: 1.6,
            zIndex: 5,
          }}
        >
          {ghostText}
        </div>
      )}
    </div>
  )
}
