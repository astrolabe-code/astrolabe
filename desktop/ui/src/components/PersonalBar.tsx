/**
 * ★★★ **自绘标题栏**（Obsidian 口径：整个窗口只有一行顶栏）
 *
 * 所有者：「主要是要合并成一行，自己绘制一个，还有把设置和搜索收进左栏」
 *
 * ```
 * [▣]  [页面工具 TopbarSlot] ······ 可拖动区 ······  [—] [□/❐] [×]
 * ```
 *
 * ⚠ 主进程 `frame:false` ⇒ 原生 — □ × 没有了，这三个由这里画，
 *   经 preload 的 win* 转发到主进程 IPC。浏览器里打开 ui/dist 时
 *   `window.astrolabe` 不存在 ⇒ 窗口按钮不渲染，不会报错。
 *
 * ⚠ 拖动区用 `-webkit-app-region: drag`（见 components.css），
 *   所有按钮 / 输入框必须 no-drag，否则点不动。
 * ⚠ 品牌名、设置、搜索都不再占这一行：品牌折成左端方块（回首页），
 *   设置与搜索收进左侧 Ribbon。
 */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'

import { ribbonActions, subscribeRibbon } from '../lib/ribbonBus'
import MenuBar from './MenuBar'
import {
  Box,
  Copy,
  Minus,
  PanelBottom,
  PanelBottomDashed,
  PanelLeft,
  PanelLeftDashed,
  Search,
  Square,
  X,
} from 'lucide-react'

interface DesktopApi {
  isDesktop?: boolean
  winMinimize?: () => Promise<boolean>
  winToggleMaximize?: () => Promise<boolean>
  winClose?: () => Promise<boolean>
  winIsMaximized?: () => Promise<boolean>
  onWinMaximized?: (cb: (value: boolean) => void) => () => void
}

/** 单个窗口控制按钮：46×35，关闭键 hover 变红 */
function WinButton({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: ReactNode
  label: string
  onClick: () => void
  danger?: boolean
}) {
  const [hover, setHover] = useState(false)
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'grid',
        placeItems: 'center',
        width: 46,
        height: 35,
        padding: 0,
        border: 0,
        borderRadius: 0,
        background: hover ? (danger ? '#e81123' : 'rgba(15,23,42,.07)') : 'transparent',
        color: hover && danger ? '#fff' : 'var(--text-sub, #6b7280)',
        cursor: 'pointer',
      }}
    >
      {icon}
    </button>
  )
}

  function TopToolButton({
    icon,
    label,
    active,
    onClick,
  }: {
    icon: ReactNode
    label: string
    active?: boolean
    onClick: () => void
  }) {
    return (
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-pressed={!!active}
        onClick={onClick}
        onDoubleClick={(e) => e.stopPropagation()}
        style={{
          display: 'grid',
          placeItems: 'center',
          width: 30,
          height: 30,
          padding: 0,
          margin: '0 1px',
          border: 0,
          borderRadius: 4,
          background: 'transparent',
          color: 'var(--text-sub, #6b7280)',
          cursor: 'pointer',
        }}
      >
        {icon}
      </button>
    )
  }


export default function PersonalBar() {
  const nav = useNavigate()
  const api = (window as unknown as { astrolabe?: DesktopApi }).astrolabe
  const hasWinApi = !!api?.winClose
  const [maximized, setMaximized] = useState(false)
    const sideBarVisible = useSyncExternalStore(subscribeRibbon, () => ribbonActions().sideBarVisible)
    const panelCollapsed = useSyncExternalStore(subscribeRibbon, () => ribbonActions().panelCollapsed)

  useEffect(() => {
    if (!hasWinApi) return
    api?.winIsMaximized?.().then((v) => setMaximized(!!v)).catch(() => {})
    return api?.onWinMaximized?.(setMaximized)
  }, [api, hasWinApi])

  const toggleMaximize = () => {
    void api?.winToggleMaximize?.()
  }

  return (
    <div
      className="app-titlebar"
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 35,
        padding: 0,
        borderBottom: '1px solid #eee',
        background: '#fff',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
        flexShrink: 0,
      }}
    >
      {/* ★ 左端方块（借鉴 Obsidian 的工作区方块）：回首页 */}
      <button
        type="button"
        title="Astrolabe · 回到首页"
        aria-label="回到首页"
        onClick={() => nav('/')}
        onDoubleClick={(e) => e.stopPropagation()}
        style={{
          display: 'grid',
          placeItems: 'center',
          width: 35,
          height: 35,
          flexShrink: 0,
          padding: 0,
          border: 0,
          background: 'transparent',
          color: '#111',
          cursor: 'pointer',
        }}
      >
        <Box size={15} strokeWidth={1.6} />
      </button>

      <MenuBar />

      {/* ★★ 顶部工作区 Tab 已按所有者要求移除；右栏编辑器 Tab 不受影响。
          TabBar 原来承担 flex:1 占位，移除后必须补 spacer，
          否则页面工具和窗口按钮会挤到左边。 */}
      <div style={{ flex: 1, minWidth: 0 }} />
        <TopToolButton
          icon={<Search size={14} strokeWidth={1.5} />}
          label="命令面板 · Ctrl+K / Ctrl+P"
          onClick={() => ribbonActions().openCommandPalette?.()}
        />
        <span style={{ width: 1, height: 16, margin: '0 3px', background: 'var(--card-border, #e5e7eb)' }} />
        <TopToolButton
          icon={sideBarVisible ? <PanelLeft size={14} strokeWidth={1.5} /> : <PanelLeftDashed size={14} strokeWidth={1.5} />}
          label={sideBarVisible ? '隐藏侧栏 · Ctrl+B' : '显示侧栏 · Ctrl+B'}
          active={!!sideBarVisible}
          onClick={() => ribbonActions().toggleSideBar?.()}
        />
        <TopToolButton
          icon={panelCollapsed === false ? <PanelBottom size={14} strokeWidth={1.5} /> : <PanelBottomDashed size={14} strokeWidth={1.5} />}
          label={panelCollapsed === false ? '隐藏下方详情面板 · Ctrl+J' : '显示下方详情面板 · Ctrl+J'}
          active={panelCollapsed === false}
          onClick={() => ribbonActions().togglePanel?.()}
        />
        <span style={{ width: 1, height: 16, margin: '0 3px', background: 'var(--card-border, #e5e7eb)' }} />


      {/* ★★ 页面级工具插槽（右上角、窗口按钮左边）：各页面 <PageBar> portal 到这里。
          ⛔ 不挂左栏 ribbon，保证左栏图标数量在每个界面都一样（Obsidian 口径）。
          横排只显图标，见 .page-tools-slot CSS。 */}
      <div
        id="page-tools-slot"
        className="page-tools-slot"
        style={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}
      />

      {hasWinApi && (
        <div style={{ display: 'flex', flexShrink: 0 }}>
          <WinButton
            icon={<Minus size={14} strokeWidth={1.5} />}
            label="最小化"
            onClick={() => void api?.winMinimize?.()}
          />
          <WinButton
            icon={maximized ? <Copy size={12} strokeWidth={1.5} /> : <Square size={12} strokeWidth={1.5} />}
            label={maximized ? '向下还原' : '最大化'}
            onClick={toggleMaximize}
          />
          <WinButton
            icon={<X size={15} strokeWidth={1.5} />}
            label="关闭"
            danger
            onClick={() => void api?.winClose?.()}
          />
        </div>
      )}
    </div>
  )
}
