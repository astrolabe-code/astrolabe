import type { ReactNode } from 'react'

/**
 * ★ 全局底部状态栏（VSCode 风格）
 *
 * 现在只提供左 / 中 / 右三个区域，不预设任何按钮。
 * 后续要加按钮时，直接传 left / center / right 即可。
 */
export default function AppStatusBar({
  left,
  center,
  right,
}: {
  left?: ReactNode
  center?: ReactNode
  right?: ReactNode
}) {
  return (
    <div className="app-status-bar" role="status">
      <div className="app-status-bar__left">
        {left ?? <span className="app-status-item">Astrolabe</span>}
      </div>
      <div className="app-status-bar__center">{center}</div>
      <div className="app-status-bar__right">
        {right ?? <span className="app-status-item">个人版</span>}
      </div>
    </div>
  )
}
