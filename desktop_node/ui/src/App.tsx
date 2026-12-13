import { useEffect, useState } from 'react'
import { Box, ChevronDown, Minus, Plus, Square, X } from 'lucide-react'
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { invoke } from './api'
import AppRibbon from './components/AppRibbon'
import CommandPalette from './components/CommandPalette'
import QuickNote from './components/QuickNote'
import { useTabTitles } from './lib/tabTitle'
import HomePage from './pages/HomePage'
import ProjectPage from './pages/ProjectPage'
import GraphPage from './pages/GraphPage'
import SettingsPage from './pages/SettingsPage'

interface Visit {
  path: string
  title: string
}

function defaultTitle(path: string): string {
  if (path === '/') return '首页'
  const parts = path.split('/').filter(Boolean)
  const last = decodeURIComponent(parts[parts.length - 1] || '')
  if (parts[0] === 'p' && parts.length === 2) return '项目'
  return last || '首页'
}

function TabBar({ onNew }: { onNew: () => void }) {
  const loc = useLocation()
  const nav = useNavigate()
  const [visits, setVisits] = useState<Visit[]>([{ path: '/', title: '首页' }])
  const [menu, setMenu] = useState(false)
  const titles = useTabTitles()
  const current = loc.pathname
  const state = loc.state as { title?: string } | null

  useEffect(() => {
    const title = state?.title ?? defaultTitle(loc.pathname)
    setVisits((prev) => {
      const i = prev.findIndex((v) => v.path === current)
      if (i < 0) return [...prev, { path: current, title }]
      if (prev[i].title === title) return prev
      const next = [...prev]
      next[i] = { path: current, title }
      return next
    })
  }, [current, state])

  const close = (path: string) => {
    const next = visits.filter((v) => v.path !== path)
    const final = next.length ? next : [{ path: '/', title: '首页' }]
    setVisits(final)
    if (path === current) nav(final[final.length - 1].path)
  }

  return (
    <div className="app-tabs">
      <div className="app-tabs-scroll">
        {visits.map((v) => (
          <div
            key={v.path}
            className={`app-tab${v.path === current ? ' active' : ''}`}
            title={titles[v.path] ?? v.title}
          >
            <button type="button" className="app-tab-label" onClick={() => nav(v.path)}>
              {titles[v.path] ?? v.title}
            </button>
            <button type="button" className="app-tab-close" title="关闭" onClick={() => close(v.path)}>
              <X size={11} strokeWidth={1.6} />
            </button>
          </div>
        ))}
      </div>
      <button type="button" className="tab-icon-btn" title="新建" onClick={onNew}>
        <Plus size={14} strokeWidth={1.6} />
      </button>
      <div className="tab-menu-wrap">
        <button
          type="button"
          className="tab-icon-btn"
          title="标签列表"
          onClick={() => setMenu((m) => !m)}
        >
          <ChevronDown size={14} strokeWidth={1.6} />
        </button>
        {menu && (
          <div className="card tab-menu">
            {visits.map((v) => (
              <button
                key={v.path}
                type="button"
                className="tab-menu-item"
                onClick={() => {
                  nav(v.path)
                  setMenu(false)
                }}
              >
                {titles[v.path] ?? v.title}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export default function App() {
  const loc = useLocation()
  const nav = useNavigate()
  const [quickOpen, setQuickOpen] = useState(false)

  return (
    <div className="app-shell">
      <div className="app-titlebar">
        <button type="button" className="titlebar-logo" title="回到首页" onClick={() => nav('/')}>
          <Box size={15} strokeWidth={1.6} />
        </button>
        <TabBar onNew={() => setQuickOpen(true)} />
        <div className="titlebar-win">
          <button type="button" title="最小化" onClick={() => void invoke('window.minimize')}>
            <Minus size={14} strokeWidth={1.5} />
          </button>
          <button type="button" title="最大化" onClick={() => void invoke('window.toggleMaximize')}>
            <Square size={12} strokeWidth={1.5} />
          </button>
          <button type="button" title="关闭" onClick={() => void invoke('window.close')}>
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      <div className="app-main">
        <AppRibbon onQuickNote={() => setQuickOpen(true)} />
        <div className="app-scroll">
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/p/:ref/settings" element={<SettingsPage />} />
            <Route path="/p/:ref/*" element={<ProjectPage />} />
            <Route path="/graph/:ref" element={<GraphPage />} />
            <Route path="*" element={<HomePage />} />
          </Routes>
        </div>
      </div>

      <CommandPalette />
      {loc.pathname === '/' && <QuickNote open={quickOpen} onOpenChange={setQuickOpen} />}
    </div>
  )
}
