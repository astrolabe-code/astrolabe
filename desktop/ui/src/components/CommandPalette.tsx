/**
 * ★★★ 真正的命令面板（VS Code Ctrl+Shift+P / Ctrl+K 风格）
 *
 * ⚠ 与左侧「搜索」面板分工：
 *   · 搜索面板：搜笔记正文 / 标题 / 节点名；
 *   · 命令面板：搜索并执行操作。
 *
 * 命令只来自当前已注册的 ribbonActions / 路由能力。
 * 没有对应能力的命令禁用，不放装饰性空命令。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

import { patchRibbon, clearRibbon, ribbonActions, subscribeRibbon } from '../lib/ribbonBus'
import { Search, X } from 'lucide-react'

interface DesktopApi {
  openDataDir?: () => Promise<boolean>
}

interface Command {
  id: string
  label: string
  group: string
  detail?: string
  hint?: string
  enabled: boolean
  run: () => void
}

const groupLabel: React.CSSProperties = {
  padding: '8px 12px 4px',
  fontSize: 10.5,
  color: 'var(--text-faint)',
  letterSpacing: 0.4,
}

const itemStyle: React.CSSProperties = {
  display: 'flex',
  gap: 8,
  width: '100%',
  textAlign: 'left',
  border: 'none',
  background: 'transparent',
  padding: '7px 12px',
  cursor: 'pointer',
  fontFamily: 'inherit',
  alignItems: 'center',
  color: 'var(--text-main, #1f2937)',
  fontSize: 12.5,
}

export default function CommandPalette() {
  const nav = useNavigate()
  const loc = useLocation()
  const actions = useSyncExternalStore(subscribeRibbon, ribbonActions)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const m = loc.pathname.match(/^\/p\/([^/]+)/)
  const projectRef = m ? decodeURIComponent(m[1]) : ''
  const api = (window as unknown as { astrolabe?: DesktopApi }).astrolabe

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && (k === 'k' || k === 'p')) {
        e.preventDefault()
        setOpen((v) => (k === 'p' ? true : !v))
      } else if (e.key === 'Escape') {
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    patchRibbon({ openCommandPalette: () => setOpen(true) })
    return () => clearRibbon(['openCommandPalette'])
  }, [])

  useEffect(() => {
    if (!open) return
    setQ('')
    setActive(0)
    const t = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(t)
  }, [open])

  const commands = useMemo<Command[]>(() => {
    const terminalTabs: Array<[string, string]> = [
      ['detail', '终端：切到详情'],
      ['community', '终端：切到社区'],
      ['flow', '终端：切到执行流'],
      ['path', '终端：切到学习路径'],
      ['qa', '终端：切到问答'],
    ]

    return [
      {
        id: 'view.explorer',
        label: '视图：打开资源管理器',
        group: '视图',
        hint: '侧栏',
        enabled: !!actions.openPanel,
        run: () => actions.openPanel?.('explorer'),
      },
      {
        id: 'view.graph',
        label: '视图：打开图谱面板',
        group: '视图',
        hint: '侧栏',
        enabled: !!actions.openPanel,
        run: () => actions.openPanel?.('graph'),
      },
      {
        id: 'view.search',
        label: '视图：打开搜索面板',
        group: '视图',
        detail: '搜笔记正文、标题、节点名',
        enabled: !!actions.openPanel,
        run: () => actions.openPanel?.('search'),
      },
      {
          id: 'board.new',
          label: '笔记：在当前节点新建白板',
          group: '笔记',
          enabled: !!actions.createBoard && !!actions.currentNodeVid,
          run: () => actions.createBoard?.(),
        },
      {
        id: 'view.toggleSideBar',
        label: actions.sideBarVisible ? '视图：隐藏侧栏' : '视图：显示侧栏',
        group: '视图',
        hint: 'Ctrl+B',
        enabled: !!actions.toggleSideBar,
        run: () => actions.toggleSideBar?.(),
      },
      {
        id: 'view.togglePanel',
        label: actions.panelCollapsed === false ? '视图：隐藏终端面板' : '视图：显示终端面板',
        group: '视图',
        hint: 'Ctrl+J',
        enabled: !!actions.togglePanel,
        run: () => actions.togglePanel?.(),
      },
      {
        id: 'view.canvasFullscreen',
        label: '视图：画布全屏',
        group: '视图',
        enabled: !!actions.maximizeCanvasFullscreen,
        run: () => actions.maximizeCanvasFullscreen?.(),
      },
      {
        id: 'project.workspace',
        label: '项目：打开工作区',
        group: '项目',
        enabled: true,
        run: () => nav('/'),
      },
      {
        id: 'project.settings',
        label: '项目：项目设置',
        group: '项目',
        enabled: !!projectRef,
        run: () => projectRef && nav(`/p/${encodeURIComponent(projectRef)}/settings`),
      },
      {
        id: 'project.refreshGraph',
        label: '项目：刷新图谱',
        group: '项目',
        enabled: !!actions.refreshGraph,
        run: () => actions.refreshGraph?.(),
      },
      {
        id: 'project.openDataDir',
        label: '项目：打开数据目录',
        group: '项目',
        enabled: !!api?.openDataDir,
        run: () => void api?.openDataDir?.(),
      },
      {
        id: 'note.save',
        label: '笔记：保存当前笔记',
        group: '笔记',
        enabled: !!actions.saveNote,
        run: () => actions.saveNote?.(),
      },
      {
        id: 'note.toggleMode',
        label: '笔记：切换阅读 / 编辑',
        group: '笔记',
        enabled: !!actions.toggleNoteMode,
        run: () => actions.toggleNoteMode?.(),
      },
      {
        id: 'note.toggleOutline',
        label: '笔记：显示 / 隐藏大纲',
        group: '笔记',
        enabled: !!actions.toggleOutline,
        run: () => actions.toggleOutline?.(),
      },
      {
        id: 'go.home',
        label: '转到：回首页',
        group: '转到',
        enabled: true,
        run: () => nav('/'),
      },
      {
        id: 'go.currentProject',
        label: '转到：当前项目',
        group: '转到',
        enabled: !!projectRef,
        run: () => projectRef && nav(`/p/${encodeURIComponent(projectRef)}`),
      },
      {
        id: 'go.userSettings',
        label: '转到：用户设置',
        group: '转到',
        enabled: true,
        run: () => nav('/me/settings'),
      },
      ...terminalTabs.map(([tab, label]) => ({
        id: `terminal.${tab}`,
        label,
        group: '终端',
        enabled: !!actions.setPanelTab,
        run: () => {
          actions.setPanelTab?.(tab)
          if (actions.panelCollapsed) actions.togglePanel?.()
        },
      })),
    ]
  }, [actions, api, nav, projectRef])

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    if (!kw) return commands
    return commands.filter((c) =>
      `${c.label} ${c.detail || ''} ${c.group}`.toLowerCase().includes(kw),
    )
  }, [commands, q])

  const groups = useMemo(() => {
    const order = ['视图', '项目', '笔记', '转到', '终端']
    return order
      .map((name) => ({ name, items: filtered.filter((c) => c.group === name) }))
      .filter((g) => g.items.length > 0)
  }, [filtered])

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])

  const run = useCallback((cmd: Command) => {
    if (!cmd.enabled) return
    setOpen(false)
    cmd.run()
  }, [])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((i) => (flat.length ? Math.min(i + 1, flat.length - 1) : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => (flat.length ? Math.max(i - 1, 0) : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const cmd = flat[active]
      if (cmd) run(cmd)
    }
  }

  if (!open) return null

  let flatIndex = -1

  return (
    <div
      onClick={() => setOpen(false)}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.28)',
        zIndex: 80,
        display: 'flex',
        justifyContent: 'center',
        paddingTop: '12vh',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 620,
          maxWidth: '92vw',
          maxHeight: '64vh',
          display: 'flex',
          flexDirection: 'column',
          background: '#fff',
          borderRadius: 10,
          border: '1px solid var(--card-border)',
          boxShadow: '0 12px 40px rgba(0,0,0,.18)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 12px',
            borderBottom: '1px solid var(--card-border)',
          }}
        >
          <Search size={14} color="var(--text-faint)" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
            placeholder="输入命令…"
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              fontSize: 14,
              fontFamily: 'inherit',
              background: 'transparent',
              color: '#111',
            }}
          />
          <button
            type="button"
            onClick={() => setOpen(false)}
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              color: 'var(--text-faint)',
              padding: 2,
            }}
          >
            <X size={14} />
          </button>
        </div>

        <div style={{ overflowY: 'auto', flex: 1 }}>
          {filtered.length === 0 && (
            <div className="faint" style={{ padding: '18px 14px', fontSize: 12.5 }}>
              没有匹配的命令。
            </div>
          )}

          {groups.map((group) => (
            <div key={group.name}>
              <div style={groupLabel}>{group.name}</div>
              {group.items.map((cmd) => {
                flatIndex += 1
                const i = flatIndex
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    disabled={!cmd.enabled}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => run(cmd)}
                    style={{
                      ...itemStyle,
                      opacity: cmd.enabled ? 1 : 0.45,
                      cursor: cmd.enabled ? 'pointer' : 'default',
                      background: active === i ? 'rgba(0,0,0,.045)' : 'transparent',
                    }}
                  >
                    <span style={{ flex: 1 }}>{cmd.label}</span>
                    {cmd.detail && (
                      <span className="faint" style={{ fontSize: 10.5 }}>
                        {cmd.detail}
                      </span>
                    )}
                    {cmd.hint && (
                      <span className="faint" style={{ fontSize: 10.5 }}>
                        {cmd.hint}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        <div
          className="faint"
          style={{
            padding: '6px 12px',
            borderTop: '1px solid var(--card-border)',
            fontSize: 11,
            display: 'flex',
            gap: 12,
          }}
        >
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>Esc 关闭</span>
          <span style={{ marginLeft: 'auto' }}>Ctrl+K 随时唤出</span>
        </div>
      </div>
    </div>
  )
}
