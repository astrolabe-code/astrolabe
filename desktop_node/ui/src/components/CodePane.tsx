import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '../api'
import { highlightCode } from '../lib/highlight'

/** 行高由实际渲染结果量出来：用户改字号后依然对得上 */
const PAD_TOP = 16

interface Props {
  projectRef: string
  /** 从节点/图谱跳过来时定位到某一行；nonce 保证同一行也能再次触发 */
  focus?: { file: string; line: number; nonce: number } | null
}

export default function CodePane({ projectRef, focus }: Props) {
  const [files, setFiles] = useState<string[]>([])
  const [active, setActive] = useState('')
  const [text, setText] = useState('')
  const [lang, setLang] = useState('')
  const [error, setError] = useState('')
  const [lineH, setLineH] = useState(12 * 1.7)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    invoke('source.tree', projectRef)
      .then((t) => {
        setFiles(t.items)
        setError('')
      })
      .catch((e) => setError(String(e)))
  }, [projectRef])

  const pick = async (file: string) => {
    setActive(file)
    try {
      const r = await invoke('source.read', projectRef, file)
      setText(r.text)
      setLang(r.lang)
      setError('')
    } catch (e) {
      setText('')
      setError(String(e))
    }
  }

  // 跳转请求：先把文件打开
  useEffect(() => {
    if (!focus?.file) return
    if (focus.file !== active) void pick(focus.file)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.file, focus?.nonce])

  // 内容变化后量一次行高（字号/字体可在设置里改）
  useEffect(() => {
    const pre = scrollRef.current?.querySelector('.code-text') as HTMLElement | null
    if (!pre) return
    const lh = parseFloat(getComputedStyle(pre).lineHeight)
    if (lh && Math.abs(lh - lineH) > 0.1) setLineH(lh)
  }, [text, lang, lineH])

  // 文件内容就绪后再滚到目标行
  useEffect(() => {
    if (!focus || !text || focus.file !== active || !scrollRef.current) return
    const el = scrollRef.current
    el.scrollTop = Math.max(0, (focus.line - 1) * lineH - el.clientHeight / 2 + lineH)
  }, [text, active, focus, lineH])

  // highlightCode 先转义再包 span，dangerouslySetInnerHTML 不会执行代码里的 HTML
  const html = useMemo(() => highlightCode(text, lang), [text, lang])
  const lineCount = text ? text.split('\n').length : 0
  const focused = !!focus && focus.file === active && focus.line > 0

  return (
    <div className="pane code-pane">
      <div className="filetree">
        {files.map((f) => (
          <button
            key={f}
            type="button"
            className={`filetree-item${f === active ? ' active' : ''}`}
            onClick={() => void pick(f)}
          >
            {f}
          </button>
        ))}
        {files.length === 0 && !error && (
          <div className="faint filetree-empty">没有可显示的文件</div>
        )}
      </div>

      <div className="code-view">
        <div className="code-view-bar faint">
          {active ? `${active} · ${lang || 'text'} · ${lineCount} 行` : '代码'}
        </div>
        <div className="code-scroll" ref={scrollRef}>
          {error ? (
            <div className="code-placeholder faint">{error}</div>
          ) : !text ? (
            <div className="code-placeholder faint">
              点击左侧文件查看代码（从节点列表选中会自动跳到它所在的行）
            </div>
          ) : (
            <>
              {focused && (
                <div
                  className="code-focus-line"
                  style={{ top: PAD_TOP + (focus.line - 1) * lineH, height: lineH }}
                />
              )}
              <div className="code-gutter" aria-hidden="true">
                {Array.from({ length: lineCount }, (_, i) => (
                  <div key={i} className={focused && i + 1 === focus.line ? 'focus' : ''}>
                    {i + 1}
                  </div>
                ))}
              </div>
              <pre className="code-text" dangerouslySetInnerHTML={{ __html: html }} />
            </>
          )}
        </div>
      </div>
    </div>
  )
}
