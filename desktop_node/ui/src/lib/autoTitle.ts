/**
 * 自动标题的**前端预览镜像**。
 * ⚠ 真正落库的是 `backend/notes.js` 的 autoTitle，两处规则必须一致，
 *   否则会出现「预览叫 A、存进去叫 B」。
 */

export const TITLE_MAX = 25

const BREAKS = '，。！？；、,.!?;'

function stripMd(s: string): string {
  return s
    .replace(/[*`_~]/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
}

export function autoTitle(body: string): string {
  for (const rawLine of (body || '').split('\n')) {
    let raw = rawLine.trim()
    if (!raw) continue
    raw = raw
      .replace(/^[#>]+/, '')
      .trim()
      .replace(/^[-*+]+/, '')
      .trim()
      .replace(/^\d+[.)]\s*/, '')
    const s = stripMd(raw)
    if (!s) continue
    if (s.length <= TITLE_MAX) return s
    const win = s.slice(0, TITLE_MAX)
    let cut = -1
    for (const ch of BREAKS) cut = Math.max(cut, win.lastIndexOf(ch))
    if (cut > 0) {
      const head = win.slice(0, cut).trim()
      if (head) return head
    }
    return s.slice(0, TITLE_MAX).trimEnd() + '…'
  }
  return ''
}
