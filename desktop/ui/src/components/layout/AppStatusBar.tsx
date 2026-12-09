import { useEffect, useSyncExternalStore, type ReactNode } from 'react'

import { personalApi } from '../../api/personal'
import { useAiBusy } from '../../lib/aiBusy'
import {
  getStatusSnapshot,
  subscribeStatus,
  publishAiStatus,
  registerRefreshAiStatus,
  clearAiStatus,
  type AiStatus,
} from '../../lib/statusBus'

/**
 * ★ 全局底部状态栏（VSCode 风格）
 *
 * 左侧：项目 / 解析状态 / 当前节点
 * 右侧：行列 / 编码 / 换行 / 语言 / AI 状态
 *
 * AI 状态不能只看「有没有请求在跑」，必须先读配置并探测。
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
  const status = useSyncExternalStore(subscribeStatus, getStatusSnapshot)
  const workbench = status.workbenchStatus
  const caret = status.caretStatus
  const aiStatus = status.aiStatus
  const aiBusy = useAiBusy()

  useEffect(() => {
    let alive = true

    const publish = (next: AiStatus) => {
      if (alive) publishAiStatus(next)
    }

    const probe = async () => {
      publish({
        state: 'checking',
        label: 'AI 检测中',
        detail: '正在读取 AI 配置并探测服务商…',
      })

      try {
        const cfg = await personalApi.aiConfig()
        const active = cfg.items.find((x) => x.id === cfg.active)

        if (!active || !cfg.active) {
          publish({
            state: 'unconfigured',
            label: 'AI 未配置',
            detail: '还没有选择 AI 服务商',
          })
          return
        }

        if (active.needs_key && !active.has_key) {
          publish({
            state: 'unconfigured',
            label: 'AI 未配置',
            detail: `${active.label} 还没有填 API Key`,
            provider: active.id,
            model: active.model,
          })
          return
        }

        if (!active.base_url.trim() || !active.model.trim()) {
          publish({
            state: 'unconfigured',
            label: 'AI 未配置',
            detail: `${active.label} 缺少 Base URL 或模型名`,
            provider: active.id,
            model: active.model,
          })
          return
        }

        const r = await personalApi.aiProbe(active.id)
        if (!alive) return

        if (r.ok) {
          publish({
            state: 'ready',
            label: 'AI 就绪',
            detail: `${active.label} · ${active.model} · ${r.latency_ms}ms`,
            provider: active.id,
            model: active.model,
            latencyMs: r.latency_ms,
          })
        } else {
          publish({
            state: 'unavailable',
            label: 'AI 不可用',
            detail: r.detail || `${active.label} 探测失败`,
            provider: active.id,
            model: active.model,
          })
        }
      } catch (e) {
        publish({
          state: 'unavailable',
          label: 'AI 不可用',
          detail: e instanceof Error ? e.message : String(e),
        })
      }
    }

    registerRefreshAiStatus(() => void probe())
    void probe()

    return () => {
      alive = false
        clearAiStatus()
    }
  }, [])

  const parse = (() => {
    const s = String(workbench?.parseState || 'none')
    if (s === 'ok') return { label: '图已就绪', color: '#16a34a' }
    if (s === 'failed' || s === 'error') return { label: '解析失败', color: '#dc2626' }
    if (s === 'stale') return { label: '需重新解析', color: '#d97706' }
    if (s === 'parsing' || s === 'running') return { label: '解析中', color: '#2563eb' }
    return { label: '未解析', color: '#94a3b8' }
  })()

  const ai = (() => {
    const s = aiStatus || {
      state: 'checking' as const,
      label: 'AI 检测中',
      detail: '等待探测 AI 服务商…',
    }
    if (aiBusy) return { label: 'AI 忙碌', color: '#d97706', detail: s.detail }
    if (s.state === 'ready') return { label: s.label, color: '#16a34a', detail: s.detail }
    if (s.state === 'checking') return { label: s.label, color: '#2563eb', detail: s.detail }
    if (s.state === 'unconfigured') return { label: s.label, color: '#94a3b8', detail: s.detail }
    return { label: s.label, color: '#dc2626', detail: s.detail }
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
          <>
            <span className="app-status-item" title={caret.name ? `光标位置 · ${caret.name}` : '光标位置'}>
              Ln {caret.line || 1}, Col {caret.column || 1}
            </span>
            {caret.encoding && (
              <span className="app-status-item" title="字符编码">{caret.encoding}</span>
            )}
            {caret.eol && (
              <span className="app-status-item" title="换行符">{caret.eol}</span>
            )}
            <span className="app-status-item" title="语言模式">{caret.language}</span>
          </>
        )}
      <span
        className="app-status-item"
        title={ai.detail}
        onClick={() => status.refreshAiStatus?.()}
        style={{ cursor: 'pointer' }}
      >
        <span
          style={{
            display: 'inline-block',
            width: 6,
            height: 6,
            borderRadius: 6,
            marginRight: 5,
            background: ai.color,
          }}
        />
        {ai.label}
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
