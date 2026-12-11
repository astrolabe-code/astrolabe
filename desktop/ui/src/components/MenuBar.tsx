import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

import { personalApi } from '../api/personal'
import { ribbonActions, subscribeRibbon, type PanelKind } from '../lib/ribbonBus'

interface DesktopApi {
  openDataDir?: () => Promise<boolean>
}

interface MenuItem {
  label: string
  hint?: string
  disabled?: boolean
  checked?: boolean
  onClick: () => void
}

interface MenuDef {
  label: string
  items: MenuItem[]
}

const menuButton = (active: boolean): React.CSSProperties => ({
  height: 27,
  padding: '0 10px',
  border: 0,
  borderRadius: 4,
  background: active ? 'var(--accent-dim, rgba(37,99,235,.08))' : 'transparent',
  color: active ? 'var(--accent, #2563eb)' : 'var(--text-sub, #475569)',
  fontSize: 12,
  cursor: 'pointer',
  WebkitAppRegion: 'no-drag',
} as React.CSSProperties)

const itemButton = (disabled: boolean): React.CSSProperties => ({
  width: '100%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 18,
  padding: '5px 10px',
  border: 0,
  borderRadius: 4,
  background: 'transparent',
  color: disabled ? 'var(--text-faint, #94a3b8)' : 'var(--text-main, #1f2937)',
  fontSize: 12,
  textAlign: 'left',
  cursor: disabled ? 'default' : 'pointer',
  opacity: disabled ? 0.55 : 1,
  WebkitAppRegion: 'no-drag',
} as React.CSSProperties)

export default function MenuBar() {
  const nav = useNavigate()
  const loc = useLocation()
  const [open, setOpen] = useState<string | null>(null)
  const actions = useSyncExternalStore(subscribeRibbon, ribbonActions)

  const api = (window as unknown as { astrolabe?: DesktopApi }).astrolabe
  const m = loc.pathname.match(/^\/p\/([^/]+)/)
  const projectRef = m ? decodeURIComponent(m[1]) : ''

  useEffect(() => {
    const close = () => setOpen(null)
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
    }
  }, [])

  const createNote = () => {
    const vid = ribbonActions().currentNodeVid
    if (!projectRef || !vid) return
    void (async () => {
      try {
        const r = await personalApi.createNote(projectRef, {
          node_vid: vid,
          kind: 'summary',
          title: '',
          body: '',
        })
        const ref = String(r.note?.ref || '')
        const title = String(r.note?.title || '小结')
        if (ref) ribbonActions().openNote?.({ ref, nodeId: vid, title })
      } catch {
        // 菜单不弹窗打断；错误由后续列表/编辑器状态体现。
      }
    })()
  }

  const switchPanelTab = (tab: string) => {
    ribbonActions().setPanelTab?.(tab)
    if (ribbonActions().panelCollapsed) ribbonActions().togglePanel?.()
  }

  const menus = useMemo<MenuDef[]>(() => [
    {
      label: '项目',
      items: [
        { label: '打开工作区', hint: '', onClick: () => nav('/') },
        {
          label: '打开数据目录',
          disabled: !api?.openDataDir,
          onClick: () => void api?.openDataDir?.(),
        },
        {
          label: '项目设置',
          disabled: !projectRef,
          onClick: () => projectRef && nav(`/p/${encodeURIComponent(projectRef)}/settings`),
        },
        {
          label: '刷新图谱',
          disabled: !actions.refreshGraph,
          onClick: () => actions.refreshGraph?.(),
        },
      ],
    },
    {
      label: '笔记',
      items: [
        {
          label: '新建小结',
          disabled: !projectRef || !actions.currentNodeVid,
          onClick: createNote,
        },
        {
          label: '保存当前笔记',
          disabled: !actions.saveNote,
          onClick: () => actions.saveNote?.(),
        },
        {
          label: '切换阅读 / 编辑',
          disabled: !actions.toggleNoteMode,
          onClick: () => actions.toggleNoteMode?.(),
        },
        {
          label: '显示 / 隐藏大纲',
          disabled: !actions.toggleOutline,
          onClick: () => actions.toggleOutline?.(),
        },
      ],
    },
    {
      label: '视图',
      items: [
        {
          label: '命令面板',
          hint: 'Ctrl+K',
          disabled: !actions.openCommandPalette,
          onClick: () => actions.openCommandPalette?.(),
        },
        {
          label: actions.sideBarVisible ? '隐藏侧栏' : '显示侧栏',
          hint: 'Ctrl+B',
          disabled: !actions.toggleSideBar,
          onClick: () => actions.toggleSideBar?.(),
        },
        {
          label: actions.panelCollapsed === false ? '隐藏终端面板' : '显示终端面板',
          hint: 'Ctrl+J',
          disabled: !actions.togglePanel,
          onClick: () => actions.togglePanel?.(),
        },
        { label: '—', disabled: true, onClick: () => undefined },
        {
          label: '资源管理器',
          disabled: !actions.openPanel,
          onClick: () => actions.openPanel?.('explorer'),
        },
        {
          label: '图谱',
          disabled: !actions.openPanel,
          onClick: () => actions.openPanel?.('graph'),
        },
        {
          label: '搜索',
          disabled: !actions.openPanel,
          onClick: () => actions.openPanel?.('search'),
        },
        {
            label: '新建白板',
            disabled: !actions.createBoard || !actions.currentNodeVid,
            onClick: () => actions.createBoard?.(),
          },
        { label: '—', disabled: true, onClick: () => undefined },
        {
          label: '画布全屏',
          disabled: !actions.maximizeCanvasFullscreen,
          onClick: () => actions.maximizeCanvasFullscreen?.(),
        },
      ],
    },
    {
      label: '转到',
      items: [
        { label: '回首页', onClick: () => nav('/') },
        {
          label: '当前项目',
          disabled: !projectRef,
          onClick: () => projectRef && nav(`/p/${encodeURIComponent(projectRef)}`),
        },
        {
          label: '项目设置',
          disabled: !projectRef,
          onClick: () => projectRef && nav(`/p/${encodeURIComponent(projectRef)}/settings`),
        },
        { label: '用户设置', onClick: () => nav('/me/settings') },
      ],
    },
    {
      label: '终端',
      items: [
        {
          label: actions.panelCollapsed === false ? '隐藏终端面板' : '显示终端面板',
          hint: 'Ctrl+J',
          disabled: !actions.togglePanel,
          onClick: () => actions.togglePanel?.(),
        },
        { label: '—', disabled: true, onClick: () => undefined },
        ...([
          ['detail', '详情'],
          ['community', '社区'],
          ['flow', '执行流'],
          ['path', '学习路径'],
          ['qa', '问答'],
        ] as const).map(([tab, label]) => ({
          label,
          checked: actions.panelTab === tab,
          disabled: !actions.setPanelTab,
          onClick: () => switchPanelTab(tab),
        })),
      ],
    },
    {
      label: '帮助',
      items: [
        { label: '用户设置', onClick: () => nav('/me/settings') },
        {
          label: 'AI 设置',
          onClick: () => nav('/me/settings'),
        },
        {
          label: '打开数据目录',
          disabled: !api?.openDataDir,
          onClick: () => void api?.openDataDir?.(),
        },
        {
          label: '命令面板',
          disabled: !actions.openCommandPalette,
          onClick: () => actions.openCommandPalette?.(),
        },
      ],
    },
  // createNote / projectRef / loc 变化都需要重算；actions 来自总线快照。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [actions, api, projectRef, nav])

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 35,
        flexShrink: 0,
        position: 'relative',
        WebkitAppRegion: 'no-drag',
      } as React.CSSProperties}
      onClick={(e) => e.stopPropagation()}
    >
      {menus.map((menu) => (
        <div key={menu.label} style={{ position: 'relative' }}>
          <button
            type="button"
            style={menuButton(open === menu.label)}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              setOpen((cur) => (cur === menu.label ? null : menu.label))
            }}
            onMouseEnter={() => {
              if (open) setOpen(menu.label)
            }}
          >
            {menu.label}
          </button>
          {open === menu.label && (
            <div
              style={{
                position: 'absolute',
                top: 32,
                left: 0,
                minWidth: 190,
                padding: 4,
                zIndex: 2000,
                background: 'var(--card, #fff)',
                border: '1px solid var(--card-border, #e5e7eb)',
                borderRadius: 6,
                boxShadow: '0 8px 28px rgba(15,23,42,.14)',
                WebkitAppRegion: 'no-drag',
              } as React.CSSProperties}
              onClick={(e) => e.stopPropagation()}
            >
              {menu.items.map((item, i) => (
                item.label === '—' ? (
                  <div
                    key={`sep-${i}`}
                    style={{ height: 1, margin: '4px 6px', background: 'var(--card-border, #e5e7eb)' }}
                  />
                ) : (
                  <button
                    key={item.label}
                    type="button"
                    disabled={item.disabled}
                    style={itemButton(!!item.disabled)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (item.disabled) return
                      item.onClick()
                      setOpen(null)
                    }}
                  >
                    <span style={{ display: 'inline-flex', gap: 6 }}>
                      <span style={{ width: 10 }}>{item.checked ? '✓' : ''}</span>
                      <span>{item.label}</span>
                    </span>
                    {item.hint && (
                      <span className="faint" style={{ fontSize: 10.5 }}>{item.hint}</span>
                    )}
                  </button>
                )
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
