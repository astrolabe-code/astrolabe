/** 界面偏好：代码字号 / 字体，写成 CSS 变量供代码页使用 */

export interface UiPrefs {
  codeFontSize: number
  codeFontFamily: string
}

export const FONT_STACKS: { label: string; value: string }[] = [
  { label: '系统等宽（默认）', value: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  { label: 'Menlo', value: 'Menlo, Monaco, Consolas, monospace' },
  { label: 'Consolas', value: 'Consolas, Menlo, monospace' },
  { label: 'Courier New', value: '"Courier New", Courier, monospace' },
  { label: 'JetBrains Mono', value: '"JetBrains Mono", Consolas, monospace' },
  { label: 'Fira Code', value: '"Fira Code", Consolas, monospace' },
]

const KEY = 'astrolabe.uiPrefs'

export const DEFAULT_PREFS: UiPrefs = {
  codeFontSize: 12,
  codeFontFamily: FONT_STACKS[0].value,
}

export function readPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT_PREFS
    const v = JSON.parse(raw) as Partial<UiPrefs>
    return {
      codeFontSize: Math.min(24, Math.max(9, Number(v.codeFontSize) || DEFAULT_PREFS.codeFontSize)),
      codeFontFamily: String(v.codeFontFamily || DEFAULT_PREFS.codeFontFamily),
    }
  } catch {
    return DEFAULT_PREFS
  }
}

export function applyPrefs(p: UiPrefs) {
  const root = document.documentElement
  root.style.setProperty('--code-font-size', `${p.codeFontSize}px`)
  root.style.setProperty('--code-font-family', p.codeFontFamily)
}

export function savePrefs(p: UiPrefs) {
  localStorage.setItem(KEY, JSON.stringify(p))
  applyPrefs(p)
}
