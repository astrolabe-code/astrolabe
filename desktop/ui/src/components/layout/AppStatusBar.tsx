import { useSyncExternalStore, type ReactNode } from 'react'

import { useAiBusy } from '../../lib/aiBusy'
import { ribbonActions, subscribeRibbon } from '../../lib/ribbonBus'

/**
 * ★ 全局底部状态栏（VSCode 风格）
 *
 * 左侧：项目 / 解析状态 / 当前节点
 * 右侧：行列 / 编码 / 换行 / 语言 / AI 状态
 *
 * 仍然保留 left / center / right 覆盖口，方便临时定制。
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
  const workbench = useSyncExternalStore(subscribeRibbon, () => ribbonActions().workbenchStatus)
  const caret = useSyncExternalStore(subscribeRibbon, () => ribbonActions().caretStatus)
  const aiBusy = useAiBusy()

  const parse = (() => {
    const s = String(workbench?.parseState || 'none')
    if (s === 'ok') return { label: '图已就绪', color: '#16a34a' }
    if (s === 'failed' || s === 'error') return { label: '解析失败', color: '#dc2626' }
    if (s === 'stale') return { label: '需重新解析', color: '#d97706' }
    if (s === 'parsing' || s === 'running') return { label: '解析中', color: '#2563eb' }
    return { label: '未解析', color: '#94a3b8' }
  })()

  const defaultLeft = (
    <>
      <span className="app-status-item" title={workbench?.projectRef || ''}>
        {workbench?.projectName || workbench?.projectRef || 'Astrolabe'}
      </span>
      <span className="app-status-item" title={workbench?.parseError || parse.label}>
        <span
          style={{
            display: 'inline-block',
            width: 6,
            height: 6,
            borderRadius: 6,
            marginRight: 5,
            background: parse.color,
          }}
        />
        {parse.label}
      </span>
      {workbench?.nodeLabel && (
        <span className="app-status-item" title={workbench.nodePath || workbench.nodeLabel}>
          {workbench.nodeLabel}
          {workbench.nodeVid != null ? ` #${workbench.nodeVid}` : ''}
        </span>
      )}
    </>
  )

  const defaultRight = (
    <>
      {caret && (
        <span className="app-status-item" title="光标位置">
          Ln {caret.line || 1}, Col {caret.column || 1}
        </span>
      )}
      <span className="app-status-item" title="字符编码">UTF-8</span>
      <span className="app-status-item" title="换行符">LF</span>
      <span className="app-status-item" title="语言模式">{caret?.language || 'Markdown'}</span>
      <span className="app-status-item" title={aiBusy ? 'AI 正在工作' : 'AI 空闲'}>
        <span
          style={{
            display: 'inline-block',
            width: 6,
            height: 6,
            borderRadius: 6,
            marginRight: 5,
            background: aiBusy ? '#d97706' : '#16a34a',
          }}
        />
        {aiBusy ? 'AI 忙碌' : 'AI 就绪'}
      </span>
    </>
  )

  return (
    <div className="app-status-bar" role="status">
      <div className="app-status-bar__left">{left ?? defaultLeft}</div>
      <div className="app-status-bar__center">{center}</div>
      <div className="app-status-bar__right">{right ?? defaultRight}</div>
    </div>
  )
}
