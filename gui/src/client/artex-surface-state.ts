// Shared ARTEX surface switch state linking sidebar.footer.action and shell.overlay portal.
import { useSyncExternalStore } from 'react'

interface ArtexSurfaceState {
  enabled: boolean
  footerCount: number
  refreshNonce: number
}

let state: ArtexSurfaceState = { enabled: false, footerCount: 0, refreshNonce: 0 }
const listeners = new Set<() => void>()

function notify(): void {
  for (const fn of listeners) fn()
}

export function getArtexSurfaceState(): ArtexSurfaceState {
  return state
}

export function setArtexSurfaceEnabled(enabled: boolean): void {
  if (state.enabled === enabled) return
  state = { ...state, enabled, refreshNonce: enabled ? state.refreshNonce + 1 : state.refreshNonce }
  notify()
}

export function registerArtexFooterToggle(): () => void {
  state = { ...state, footerCount: state.footerCount + 1 }
  notify()
  let released = false
  return () => {
    if (released) return
    released = true
    state = { ...state, footerCount: Math.max(0, state.footerCount - 1) }
    notify()
  }
}

export function resetArtexSurfaceState(): void {
  state = { enabled: false, footerCount: 0, refreshNonce: 0 }
  notify()
}

export function useArtexSurfaceState(): ArtexSurfaceState {
  return useSyncExternalStore(
    cb => { listeners.add(cb); return () => { listeners.delete(cb) } },
    () => state,
    () => state,
  )
}
