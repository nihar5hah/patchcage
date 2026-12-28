// Shared per-session state linking composer AgentSelector, input dock strip, and chat header.
import { useSyncExternalStore } from 'react'
import type { ActiveModelVerdict } from './compat.js'

export interface QuickForgeSummary {
  passed: number
  total: number
  rate: number
  errors: number
  by_category: Record<string, string>
  model?: string
}

export type QuickForgeState =
  | { status: 'idle' }
  | { status: 'running'; label: string }
  | { status: 'done'; label: string; summary: QuickForgeSummary }
  | { status: 'error'; label: string; message: string }

export interface SessionDockState {
  selectedRef?: string | null
  selectedName?: string
  activeModel?: string
  verdict?: ActiveModelVerdict
  forge: QuickForgeState
  dismissedKey?: string
}

const EMPTY: SessionDockState = { forge: { status: 'idle' } }
const store = new Map<string, SessionDockState>()
const listeners = new Map<string, Set<() => void>>()
const aborters = new Map<string, AbortController>()

function notify(sessionId: string): void {
  for (const fn of listeners.get(sessionId) ?? []) fn()
}

export function getSessionDockState(sessionId: string): SessionDockState {
  return store.get(sessionId) ?? EMPTY
}

export function updateSessionDockState(sessionId: string, patch: Partial<SessionDockState>): void {
  const prev = store.get(sessionId) ?? EMPTY
  store.set(sessionId, { ...prev, ...patch })
  notify(sessionId)
}

export function setSessionDockAbort(sessionId: string, controller: AbortController | undefined): void {
  if (controller) aborters.set(sessionId, controller)
  else aborters.delete(sessionId)
}

export function cancelQuickForge(sessionId: string): void {
  aborters.get(sessionId)?.abort()
  aborters.delete(sessionId)
  updateSessionDockState(sessionId, { forge: { status: 'idle' } })
}

export function useSessionDockState(sessionId: string): SessionDockState {
  return useSyncExternalStore(
    cb => {
      let set = listeners.get(sessionId)
      if (!set) { set = new Set(); listeners.set(sessionId, set) }
      set.add(cb)
      return () => { set?.delete(cb); if (set?.size === 0) listeners.delete(sessionId) }
    },
    () => getSessionDockState(sessionId),
    () => EMPTY,
  )
}

/** Test-only / teardown helper to clear one session's dock state. */
export function clearSessionDockState(sessionId: string): void {
  aborters.get(sessionId)?.abort()
  aborters.delete(sessionId)
  store.delete(sessionId)
  notify(sessionId)
}
