import { useEffect, useState } from 'react'
import { ArrowLeft, FolderOpen, RefreshCw, Trash2 } from 'lucide-react'
import { useNavigate, useParams } from 'react-router-dom'
import { invoke } from '../api'
import ConfirmDialog from '../components/ConfirmDialog'
import { FONT_STACKS, readPrefs, savePrefs, type UiPrefs } from '../lib/uiPrefs'
import type { AppInfo, CurateLogItem, Project, WritingProgress } from '../../../shared/contract'

const ACTION_LABEL: Record<string, string> = {
  add_node: '加节点',
  update_node: '改节点',
  remove_node: '删节点',
  add_edge: '加边',
  update_edge: '改边',
  remove_edge: '删边',
}

export default function SettingsPage() {
  const { ref: routeRef } = useParams()
  const nav = useNavigate()

  const [info, setInfo] = useState<AppInfo | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [ref, setRef] = useState(routeRef || '')
  const [progress, setProgress] = useState<WritingProgress | null>(null)
  const [log, setLog] = useState<CurateLogItem[]>([])
  const [prefs, setPrefs] = useState<UiPrefs>(() => readPrefs())
  const [draft, setDraft] = useState<UiPrefs>(() => readPrefs())
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)

  useEffect(() => {
    invoke('app.info').then(setInfo).catch(() => {})
    invoke('projects.list')
      .then((list) => {
        setProjects(list)
        setRef((cur) => cur || list[0]?.ref || '')
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!ref) {
      setProgress(null)
      setLog([])
      return
    }
    invoke('progress.writing', ref).then(setProgress).catch(() => setProgress(null))
    invoke('curate.manual', ref)
      .then((m) => setLog(m.log))
      .catch(() => setLog([]))
  }, [ref])

  const project = projects.find((p) => p.ref === ref) || null
  const changed =
    draft.codeFontSize !== prefs.codeFontSize || draft.codeFontFamily !== prefs.codeFontFamily

  const back = () => {
    if (project) nav(`/p/${project.ref}`, { state: { title: project.name } })
    else nav('/')
  }

  const reparse = async () => {
    if (!project) return
    setBusy(true)
    setErr('')
    try {
      await invoke('project.parse', project.ref)
      setProgress(await invoke('progress.writing', project.ref))
    } catch (e) {
      setErr(String(e))
    } finally {
      setBusy(false)
    }
  }

  const removeProject = async () => {
    if (!project) return
    try {
      await invoke('projects.remove', project.ref)
      setConfirmRemove(false)
      nav('/')
    } catch (e) {
      setErr(String(e))
    }
  }

  const applyPrefs = () => {
    savePrefs(draft)
    setPrefs(draft)
  }

  return (
    <div className="settings-page">
      <div className="settings-head">
        <button type="button" className="btn ghost" onClick={back}>
          <ArrowLeft size={13} /> 返回
        </button>
        <span className="settings-title">设置</span>
      </div>

      {err && <div className="pane-error">{err}</div>}

      <section className="settings-card">
        <div className="settings-card-title">关于</div>
        <div className="settings-row">
          <span className="faint">版本</span>
          <span>{info?.version || '—'}</span>
        </div>
        <div className="settings-row">
          <span className="faint">运行时</span>
          <span>
            Electron {info?.electron || '—'} · Node {info?.node || '—'}
          </span>
        </div>
        <div className="settings-row">
          <span className="faint">数据目录</span>
          <span className="settings-path">{info?.dataDir || '—'}</span>
          <button type="button" className="link-btn" onClick={() => void invoke('shell.openDataDir')}>
            <FolderOpen size={11} /> 打开
          </button>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-title">外观</div>
        <div className="settings-row">
          <span className="faint">代码字号</span>
          <input
            type="number"
            min={9}
            max={24}
            value={draft.codeFontSize}
            onChange={(e) => setDraft({ ...draft, codeFontSize: Number(e.target.value) || 12 })}
          />
          <span className="faint">px（9–24）</span>
        </div>
        <div className="settings-row">
          <span className="faint">代码字体</span>
          <select
            value={draft.codeFontFamily}
            onChange={(e) => setDraft({ ...draft, codeFontFamily: e.target.value })}
          >
            {FONT_STACKS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
        <div className="settings-preview" style={{ fontFamily: draft.codeFontFamily, fontSize: draft.codeFontSize }}>
          int main(void) {'{'} return 0; {'}'}
        </div>
        {changed && (
          <div className="settings-actions">
            <button type="button" className="btn" onClick={() => setDraft(prefs)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={draft.codeFontSize < 9 || draft.codeFontSize > 24}
              onClick={applyPrefs}
            >
              确认
            </button>
          </div>
        )}
      </section>

      {project && (
        <section className="settings-card">
          <div className="settings-card-title">项目：{project.name}</div>
          <div className="settings-row">
            <span className="faint">源码目录</span>
            <span className="settings-path">{project.root || '手动结构（无源码）'}</span>
          </div>
          <div className="settings-row">
            <span className="faint">笔记位置</span>
            <span className="settings-path">{project.dataDir}</span>
          </div>
          <div className="settings-row">
            <span className="faint">规模</span>
            <span>
              {progress ? `${progress.nodes} 个节点 · ${progress.noted} 个有笔记 · ${progress.summary} 个有小结` : '—'}
            </span>
          </div>

          <div className="settings-sub">改图记录</div>
          {log.length === 0 && <div className="faint settings-empty">还没有改图记录</div>}
          {log.slice(0, 8).map((it) => (
            <div key={it.id} className="settings-log">
              <span className="settings-log-action">{ACTION_LABEL[it.action] || it.action}</span>
              <span className="settings-log-reason">{it.reason}</span>
              <span className="faint">{new Date(it.at).toLocaleDateString()}</span>
            </div>
          ))}

          <div className="settings-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void reparse()}>
              <RefreshCw size={12} /> {busy ? '重新解析中…' : '重新解析'}
            </button>
            <button type="button" className="link-btn" onClick={() => setConfirmRemove(true)}>
              <Trash2 size={11} /> 从清单移除
            </button>
          </div>
          <div className="faint settings-hint">
            从清单移除只把项目从列表里拿掉，笔记与 .astrolabe/ 目录原样保留。
          </div>
        </section>
      )}

      {!project && (
        <section className="settings-card">
          <div className="settings-card-title">项目</div>
          <div className="faint settings-empty">还没有导入项目，先从首页选一个源码目录。</div>
        </section>
      )}

      <ConfirmDialog
        open={confirmRemove}
        title="从清单移除"
        message={`把「${project?.name || ''}」从项目列表移除？磁盘上的笔记不会删。`}
        onConfirm={() => void removeProject()}
        onCancel={() => setConfirmRemove(false)}
      />
    </div>
  )
}
