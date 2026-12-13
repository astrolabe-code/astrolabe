import { useEffect, useState } from 'react'
import { FolderOpen, Plus, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../api'
import type { Project, ScanResult } from '../../../shared/contract'

interface ParsedProject {
  ref: string
  name: string
  nodes: number
  edges: number
}

export default function HomePage() {
  const nav = useNavigate()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [blankOpen, setBlankOpen] = useState(false)
  const [blankName, setBlankName] = useState('新结构')
  const [error, setError] = useState('')

  // 选目录 ⇒ 先看扫描结果，⛔ 不直接跳进项目页
  const [picked, setPicked] = useState('')
  const [scan, setScan] = useState<ScanResult | null>(null)
  const [scanning, setScanning] = useState(false)
  const [parsing, setParsing] = useState(false)
  const [parsed, setParsed] = useState<ParsedProject | null>(null)

  useEffect(() => {
    invoke('projects.list')
      .then(setProjects)
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false))
  }, [])

  const pick = async () => {
    setError('')
    try {
      const dir = await invoke('dialog.pickDirectory')
      if (!dir) return
      setPicked(dir)
      setScan(null)
      setParsed(null)
      setScanning(true)
      setScan(await invoke('fs.scan', dir))
    } catch (e) {
      setError(String(e))
    } finally {
      setScanning(false)
    }
  }

  const startParse = async () => {
    if (!picked || !scan) return
    setParsing(true)
    setError('')
    try {
      const p = await invoke('projects.add', picked)
      const r = await invoke('project.parse', p.ref)
      setParsed({ ref: p.ref, name: p.name, nodes: r.nodes, edges: r.edges })
    } catch (e) {
      setError(String(e))
    } finally {
      setParsing(false)
    }
  }

  const createBlank = async () => {
    setError('')
    try {
      const p = await invoke('projects.createBlank', blankName.trim() || '新结构')
      setBlankOpen(false)
      nav(`/p/${p.ref}`, { state: { title: p.name } })
    } catch (e) {
      setError(String(e))
    }
  }

  const remove = async (ref: string) => {
    await invoke('projects.remove', ref)
    setProjects(await invoke('projects.list'))
  }

  const back = () => {
    setPicked('')
    setScan(null)
    setParsed(null)
    setError('')
  }

  // ---------------------------------------------------------------- 扫描结果页
  if (picked) {
    return (
      <div className="import-page">
        <div className="import-shell">
          <div className="import-path">{picked}</div>

          {scanning && <div className="faint">正在扫描…</div>}

          {scan && !scanning && (
            <div className="import-card">
              <div>
                找到 <b>{scan.files}</b> 个可读文件 · 用时 {scan.elapsedMs} ms
              </div>
              <div className="import-ext">
                {scan.byExt.slice(0, 6).map((x) => `${x.ext} ${x.n}`).join(' · ')}
              </div>
              {!!scan.otherFiles && (
                <div className="faint import-other">
                  另有 {scan.otherFiles} 个代码文件这一版还解析不了
                  {scan.otherByExt.length
                    ? `（${scan.otherByExt.map((x) => `${x.ext} ${x.n}`).join(' · ')}）`
                    : ''}
                </div>
              )}
            </div>
          )}

          {error && <div className="home-error">{error}</div>}

          {!parsed && (
            <button
              type="button"
              className="import-primary"
              disabled={parsing || !scan}
              onClick={() => void startParse()}
            >
              {parsing ? '正在解析…' : '开始解析'}
            </button>
          )}

          {parsed && (
            <div className="import-done">
              <div>
                解析完成：<b>{parsed.name}</b> · {parsed.nodes} 个节点 · {parsed.edges} 条关系
              </div>
              <button
                type="button"
                className="import-primary"
                onClick={() => nav(`/p/${parsed.ref}`, { state: { title: parsed.name } })}
              >
                打开
              </button>
            </div>
          )}

          <button type="button" className="import-back" onClick={back}>
            返回
          </button>
        </div>
      </div>
    )
  }

  // ---------------------------------------------------------------- 首页
  return (
    <div className="home-page">
      <div className="home-heading">
        <span>已导入的源码</span>
        <span className="faint">
          {projects.length > 1 ? `共 ${projects.length} 个` : projects.length === 0 ? '还没有导入' : ''}
        </span>
        {projects.length > 0 && (
          <button type="button" className="home-add-small" onClick={() => void pick()}>
            <Plus size={12} /> 导入新源码
          </button>
        )}
      </div>

      {loading && <div className="faint">读取中…</div>}

      {!loading && projects.length === 0 && (
        <div className="home-empty">
          <div className="home-empty-tip">选择一个源码目录，解析出结构后，就能在函数旁边写笔记</div>
          <button type="button" className="home-primary" onClick={() => void pick()}>
            <FolderOpen size={18} /> 选择源码目录
          </button>
          <div className="home-blank-row">
            <button type="button" className="home-link" onClick={() => setBlankOpen((v) => !v)}>
              或者：从零建一个结构（不用源码，自己加节点和连线）
            </button>
          </div>
          {blankOpen && (
            <div className="home-blank-form">
              <input
                value={blankName}
                onChange={(e) => setBlankName(e.target.value)}
                placeholder="结构名字"
              />
              <button type="button" className="home-primary small" onClick={() => void createBlank()}>
                创建
              </button>
            </div>
          )}
          <div className="home-note">笔记存在你选的那个目录里（.astrolabe/），不会上传。</div>
        </div>
      )}

      {projects.length > 0 && (
        <div className="home-grid">
          {projects.map((p) => (
            <div key={p.ref} className="home-card">
              <button
                type="button"
                className="home-card-main"
                title={p.root}
                onClick={() => nav(`/p/${p.ref}`, { state: { title: p.name } })}
              >
                <div className="home-card-title">{p.name}</div>
                <div className="faint home-card-path">{p.root}</div>
              </button>
              <button
                type="button"
                className="home-card-del"
                title="从清单移除"
                onClick={() => void remove(p.ref)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <div className="home-error">{error}</div>}
    </div>
  )
}
