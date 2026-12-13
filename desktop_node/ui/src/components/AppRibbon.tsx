import { useState } from 'react'
import { FolderOpen, Lightbulb, MoreHorizontal, Search, Settings } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import type { Project } from '../../../shared/contract'

interface Props {
  onQuickNote: () => void
}

type Panel = 'search' | 'about' | 'menu' | null

export default function AppRibbon({ onQuickNote }: Props) {
  const nav = useNavigate()
  const [panel, setPanel] = useState<Panel>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [error, setError] = useState('')

  const toggle = async (k: Exclude<Panel, null>) => {
    if (panel === k) {
      setPanel(null)
      return
    }
    setError('')
    if (k === 'search') setProjects(await invoke('projects.list').catch(() => []))
    setPanel(k)
  }

  const openDataDir = async () => {
    setPanel(null)
    try {
      await invoke('shell.openDataDir')
    } catch (e) {
      setError(String(e))
      setPanel('about')
    }
  }

  return (
    <div className="app-ribbon">
      <button
        type="button"
        className={`ribbon-item${panel === 'search' ? ' active' : ''}`}
        title="搜索 · 快速跳转"
        onClick={() => void toggle('search')}
      >
        <Search size={16} strokeWidth={1.5} />
      </button>
      <button
        type="button"
        className="ribbon-item"
        title="写一笔"
        onClick={() => {
          setPanel(null)
          onQuickNote()
        }}
      >
        <Lightbulb size={16} strokeWidth={1.5} />
      </button>
      <button
        type="button"
        className="ribbon-item"
        title="设置"
        onClick={() => {
          setPanel(null)
          nav('/settings')
        }}
      >
        <Settings size={16} strokeWidth={1.5} />
      </button>
      <button type="button" className="ribbon-item" title="打开数据目录" onClick={() => void openDataDir()}>
        <FolderOpen size={16} strokeWidth={1.5} />
      </button>
      <div className="ribbon-spacer" />
      <button
        type="button"
        className={`ribbon-item${panel === 'menu' ? ' active' : ''}`}
        title="更多功能"
        onClick={() => void toggle('menu')}
      >
        <MoreHorizontal size={16} strokeWidth={1.5} />
      </button>

      {panel && (
        <div className="card ribbon-popover">
          {panel === 'search' && (
            <>
              <div className="ribbon-popover-title">快速跳转</div>
              {projects.length === 0 && <div className="faint">还没有导入的项目</div>}
              {projects.map((p) => (
                <button
                  key={p.ref}
                  type="button"
                  className="ribbon-popover-item"
                  onClick={() => {
                    setPanel(null)
                    nav(`/p/${p.ref}`, { state: { title: p.name } })
                  }}
                >
                  {p.name}
                </button>
              ))}
            </>
          )}
          {panel === 'about' && (
            <>
              <div className="ribbon-popover-title">关于</div>
              <div className="faint">Astrolabe 个人版 · Node 全栈</div>
              <div className="faint">笔记存在项目目录的 .astrolabe/ 里，不会上传。</div>
              {error && <div className="pane-error">{error}</div>}
            </>
          )}
          {panel === 'menu' && (
            <>
              <button
                type="button"
                className="ribbon-popover-item"
                onClick={() => {
                  setPanel(null)
                  nav('/')
                }}
              >
                回到首页
              </button>
              <button type="button" className="ribbon-popover-item" onClick={() => setPanel('about')}>
                关于
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
