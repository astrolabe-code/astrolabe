/**
 * ★ VSCode 风格 Editor breadcrumb
 *
 * 放在 editor tab 下方，不再在 tab 上方单独占一条“节点信息条”。
 * 只负责展示路径语义，不做跳转，不参与编辑器状态。
 */

export interface Crumb {
  label: string
  title?: string
  mono?: boolean
  muted?: boolean
}

export default function EditorBreadcrumb({ items }: { items: Crumb[] }) {
  if (!items.length) return null

  return (
    <div
      className="editor-breadcrumb"
      style={{
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        height: 22,
        minHeight: 22,
        padding: '0 12px',
        borderBottom: '1px solid var(--card-border, rgba(30,64,105,.10))',
        background: 'var(--card, #fff)',
        color: 'var(--text-faint, #94a3b8)',
        fontSize: 11.5,
        lineHeight: 1,
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        userSelect: 'none',
      }}
    >
      {items.map((it, i) => (
        <span key={`${it.label}-${i}`} style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
          {i > 0 && (
            <span style={{ margin: '0 3px', opacity: 0.65, flex: 'none' }}>›</span>
          )}
          <span
            title={it.title || it.label}
            style={{
              maxWidth: i === items.length - 1 ? 320 : 180,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              fontFamily: it.mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
              color: it.muted
                ? 'var(--text-faint, #94a3b8)'
                : i === items.length - 1
                  ? 'var(--text-sub, #475569)'
                  : 'var(--text-faint, #94a3b8)',
            }}
          >
            {it.label}
          </span>
        </span>
      ))}
    </div>
  )
}
