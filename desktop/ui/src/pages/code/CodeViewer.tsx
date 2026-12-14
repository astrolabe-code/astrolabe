import { useEffect, useRef, useState } from 'react'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

import { baseExtensions, focusLine, loadLanguage } from './cmSetup'

interface CodeViewerProps {
  text: string
  /** 语言标识（cmSetup.loadLanguage 按需加载） */
  lang: string
  /** 当前节点所在行（1 起）；会滚到中央并高亮 */
  focus?: number | null
  /** ★ 仿写模式：可编辑，文本变化时回传 */
  editable?: boolean
  onChange?: (text: string) => void
  /** ★ 仿写：正文变化由编辑器自己产生，不要因 text prop 变化重建 */
  mountOnly?: boolean
  /** ★ 光标位置上报（状态栏 Ln/Col 用） */
  onCaretChange?: (pos: { line: number; column: number }) => void
  /** ★ 节点源码右键菜单：聚焦这个节点 */
  onFocusNode?: () => void
}

/**
 * ★★ 只读/可编辑代码视窗（CodeMirror 6）
 *
 * ⚠ 文本/语言变化 ⇒ 重建 EditorState（文件一般几百行，重建足够快且状态干净）
 * ⚠ 只改「选中行」时不重建，只发一个 StateEffect ⇒ 点图谱节点时不会闪
 */
export default function CodeViewer({
  text,
  lang,
  focus,
  editable,
  onChange,
  mountOnly,
  onCaretChange,
  onFocusNode,
}: CodeViewerProps) {
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onCaretChangeRef = useRef(onCaretChange)
  onCaretChangeRef.current = onCaretChange
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)

  // ★ 仿写编辑：text 变化是编辑器自己打出来的，⛔ 不能重建 EditorState（会丢光标）。
  //   切换文件 / 语言 / 可编辑性变化时才重建。
  const rebuildKey = mountOnly
    ? `${lang}|${editable ? 'edit' : 'read'}`
    : `${text}|${lang}|${editable ? 'edit' : 'read'}`

  useEffect(() => {
    let cancelled = false

    const reportCaret = (view: EditorView) => {
      const pos = view.state.selection.main.head
      const line = view.state.doc.lineAt(pos)
      onCaretChangeRef.current?.({ line: line.number, column: pos - line.from + 1 })
    }

    void (async () => {
      const langExt = await loadLanguage(lang)
      if (cancelled || !host.current) return

      const listeners: Extension[] = []

      if (onCaretChange || (editable && onChange)) {
        listeners.push(EditorView.updateListener.of((u) => {
          if (u.docChanged && editable && onChange) onChange(u.state.doc.toString())
          if (u.selectionSet || u.focusChanged || u.docChanged) reportCaret(u.view)
        }))
      }

      const state = EditorState.create({
        doc: text,
        extensions: [
          ...baseExtensions({ readOnly: !editable }),
          ...(langExt ? [langExt] : []),
          ...listeners,
        ],
      })
      const view = new EditorView({ state, parent: host.current })
      viewRef.current = view
      if (focus) focusLine(view, focus)
      reportCaret(view)
    })()

    return () => {
      cancelled = true
      viewRef.current?.destroy()
      viewRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuildKey])

  useEffect(() => {
    if (viewRef.current) focusLine(viewRef.current, focus ?? null)
  }, [focus])

  return (
    <>
      <div
        ref={host}
        style={{ height: '100%', minHeight: 0, overflow: 'hidden' }}
        aria-label="源码内容"
        onContextMenu={onFocusNode ? (e) => {
          e.preventDefault()
          setCtxMenu({ x: e.clientX, y: e.clientY })
        } : undefined}
      />
      {ctxMenu && onFocusNode && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 999 }}
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null) }}
          />
          <div
            style={{
              position: 'fixed', left: ctxMenu.x, top: ctxMenu.y, zIndex: 1000,
              background: '#fff', color: '#1f2937', border: '1px solid #d1d5db',
              borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.2)',
              padding: '4px 0', minWidth: 150, fontSize: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{ padding: '5px 12px', cursor: 'pointer', whiteSpace: 'nowrap' }}
              onMouseEnter={(e) => { e.currentTarget.style.background = '#eff6ff' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              onClick={() => {
                setCtxMenu(null)
                onFocusNode()
              }}
            >
              聚焦这个节点
            </div>
          </div>
        </>
      )}
    </>
  )
}
