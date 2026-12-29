// Process-local bridge between the global plugin instance (lib/index.js) and the
// preset-scoped bridge plugin (lib/preset-bridge.mjs).
//
// The edge preset (`edge-collab-agent`) is mounted in its own Cordis scope, so
// only plugins declared INSIDE that preset can register preset-scoped prompt
// context and model tools. The slot lives on globalThis via Symbol.for so the
// two sides share it even if a loader resolves the package through two distinct
// URLs/symlinks inside one dsh process.
//
// Multi-instance: the slot holds an ordered registry of live hosts instead of a
// single value. Session-scoped lookups pick the host that owns the session
// (edgeSessionId or a bound thread session); unscoped lookups fall back to the
// most recently registered host. Stopping one instance removes only that host
// and never clears a still-live instance's bridge.
const SLOT = Symbol.for('@local/dsh-edge-collab/preset-host-bridge')
const REGISTRY_VERSION = 2

function registry() {
  let r = globalThis[SLOT]
  if (!r || r.version !== REGISTRY_VERSION || !Array.isArray(r.hosts)) {
    r = { version: REGISTRY_VERSION, hosts: [], last: null }
    globalThis[SLOT] = r
  }
  return r
}

function hostOwnsSession(host, sessionId) {
  if (!host || !sessionId) return false
  try {
    if (typeof host.presetOwnsSession === 'function') return host.presetOwnsSession(sessionId) === true
  } catch { /* ownership probe is best-effort */ }
  return false
}

export function setPresetHostBridge(host) {
  const r = registry()
  if (!host) {
    r.hosts = []
    r.last = null
    return
  }
  if (!r.hosts.includes(host)) r.hosts.push(host)
  r.last = host
}

export function clearPresetHostBridge(host) {
  const r = registry()
  if (host === undefined) {
    r.hosts = []
    r.last = null
    return
  }
  r.hosts = r.hosts.filter((h) => h !== host)
  if (r.last === host) r.last = r.hosts.length ? r.hosts[r.hosts.length - 1] : null
}

export function getPresetHostBridge(sessionId = null) {
  const r = registry()
  if (sessionId) {
    const sid = String(sessionId)
    for (let i = r.hosts.length - 1; i >= 0; i--) {
      if (hostOwnsSession(r.hosts[i], sid)) return r.hosts[i]
    }
  }
  return r.last ?? r.hosts[r.hosts.length - 1] ?? null
}
