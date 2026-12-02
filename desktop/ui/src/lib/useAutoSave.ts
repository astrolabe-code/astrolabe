import { useCallback, useEffect, useRef } from 'react'

/**
 * ★★★ **防抖自动保存 + 关闭前落盘**（唯一实现）
 *
 * 所有者（2026-12-02）：「笔记保存应该跟仿写文件保存一样……为何还有两套保存代码？
 *   统一成一个保存功能就完了呗。」
 *
 * 仿写和笔记的保存流程确实只差「存到哪」，调度部分完全一样：
 *
 * ```
 * 内容变化 → 800ms 没有新变化 → 写一次
 * 关 tab / 切走 → 立刻写（不等防抖）
 * ```
 *
 * 所以调度收在这里，调用方只提供「怎么写」：
 *
 * ```tsx
 * const { schedule, flush } = useAutoSave(async () => {
 *   await personalApi.saveImitation(projectRef, no, textRef.current)
 * })
 * ```
 *
 * ⚠ `save` 每次渲染都会变（闭包依赖 state）—— 内部用 ref 存最新版，
 *   ⛔ 不要让调用方为了「拿到最新版」去搞 useCallback 依赖地狱。
 * ⚠ `flush()` 会等写完才返回（关闭前的调用方通常不 await，先关再说）；
 *   `schedule()` 永远不返回 Promise，失败静默 —— 错误由 `save` 内部自己记。
 */
export function useAutoSave(
  save: () => Promise<void>,
  { delay = 800 }: { delay?: number } = {},
) {
  const timer = useRef<number | undefined>(undefined)
  const saveRef = useRef(save)
  saveRef.current = save

  /** 取消还没触发的那一次（不写） */
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current)
  }, [])

  /** 内容变了：delay 毫秒内没有新变化才真正写 */
  const schedule = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      void saveRef.current().catch(() => undefined)
    }, delay)
  }, [delay])

  /** 关闭 / 切走前：立刻写，不等防抖 */
  const flush = useCallback(async () => {
    window.clearTimeout(timer.current)
    await saveRef.current()
  }, [])

  // 组件卸载时别留下定时器（半路卸载还会写一次，反而容易写到已关闭的 tab）
  useEffect(() => cancel, [cancel])

  return { schedule, flush, cancel }
}
