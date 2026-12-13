import { useSyncExternalStore } from 'react'

/** 标签标题覆盖表：新建笔记保存后把「项目」改成真实标题 */
const titles = new Map<string, string>()
const listeners = new Set<() => void>()
let snapshot: Record<string, string> = {}

function emit() {
  snapshot = Object.fromEntries(titles)
  listeners.forEach((l) => l())
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export function setTabTitle(path: string, title: string) {
  const next = title.trim()
  if (!next || titles.get(path) === next) return
  titles.set(path, next)
  emit()
}

export function tabTitleOf(path: string): string | undefined {
  return titles.get(path)
}

export function useTabTitles(): Record<string, string> {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
}
