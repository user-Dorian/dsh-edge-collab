// ── 进程内事件通道（contracts-p3 §0：跨模块数据只走事件或显式方法调用）────
// Minimal emit/on bus. No wildcards, no async guarantees — handlers run
// synchronously in registration order; a throwing handler is isolated (warn +
// continue) so one module can never break another's emit.

export function createBus(log = null) {
  const handlers = new Map() // event → Set<fn>
  return {
    on(event, fn) {
      if (typeof fn !== 'function') return () => {}
      let set = handlers.get(event)
      if (!set) { set = new Set(); handlers.set(event, set) }
      set.add(fn)
      return () => set.delete(fn)
    },
    off(event, fn) {
      handlers.get(event)?.delete(fn)
    },
    emit(event, payload) {
      const set = handlers.get(event)
      if (!set) return
      for (const fn of [...set]) {
        try { fn(payload) } catch (err) {
          const reason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
          console.warn(`[a2a-bus] handler for '${String(event).slice(0, 40)}' threw:`, reason)
          try {
            log?.event?.('error', 'bus_handler_error', {
              reason, ok: false, error: reason,
              note: `handler for '${String(event).slice(0, 40)}' threw: ${reason}`,
            })
          } catch { /* logging never breaks bus */ }
        }
      }
    },
  }
}
