// Structural view of the ui-commands client contract.
//
// The GUI plugin does not depend on `@deepseek-ai/dsh-client-ui-commands`, so
// these shapes mirror the published contract instead of importing it. They are
// only used to type `ctx.get('commandUi')`, which the runtime owns.

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One row of a native picker. */
export interface CommandSelectOption {
  id: string
  label: string
  detail?: string
  badge?: string
}

/** The session a contribution acts on. */
export interface CommandSession {
  readonly sessionId: SessionId
}

/** What a contribution's invocation draws. */
export type CommandUiSpec =
  | {
    readonly kind: 'popupSelect'
    readonly searchMode?: 'substring' | 'fuzzy-label'
    options(session: CommandSession, signal: AbortSignal): Promise<readonly CommandSelectOption[]>
    onSelect(option: CommandSelectOption, session: CommandSession): void | Promise<void>
  }
  | { readonly kind: 'action'; run(session: CommandSession): void }

/** One client-owned slash command. */
export interface CommandContribution {
  name: string
  label?(): string
  description?(): string
  available(session: CommandSession): boolean
  ui: CommandUiSpec
}

/** The command surface registration face. */
export interface CommandUiContract {
  register(contribution: CommandContribution): () => void
}

/** Narrow one JSON payload to the row array the backend returns. */
export function profileRows(value: JsonValue): CommandSelectOption[] {
  // The host answers a ToolValue envelope: `{ ok, data }`.
  const envelope = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, JsonValue> : undefined
  const list = Array.isArray(value) ? value : Array.isArray(envelope?.data) ? envelope.data as JsonValue[] : []
  if (list.length === 0) return []
  const rows: CommandSelectOption[] = []
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, JsonValue>
    if (typeof record.ref !== 'string' || typeof record.name !== 'string') continue
    const parts: string[] = []
    if (typeof record.description === 'string' && record.description !== '') parts.push(record.description)
    const compat = typeof record.compatibility === 'object' && record.compatibility !== null && !Array.isArray(record.compatibility)
      ? record.compatibility as Record<string, JsonValue> : undefined
    if (compat) {
      const works = Array.isArray(compat.works_on) ? compat.works_on.length : 0
      const refused = Array.isArray(compat.refused_on) ? compat.refused_on.length : 0
      const total = works + refused
      const best = typeof compat.best === 'object' && compat.best !== null && !Array.isArray(compat.best)
        ? (compat.best as Record<string, JsonValue>).model : undefined
      if (total > 0) parts.push(`${works}/${total}${typeof best === 'string' ? ` · ★ ${best}` : ''}`)
    }
    const badge = typeof record.compose === 'string' && record.compose !== '' ? record.compose : undefined
    rows.push({
      id: record.ref,
      label: record.name,
      ...(parts.length > 0 ? { detail: parts.join(' — ') } : {}),
      ...(badge ? { badge } : {}),
    })
  }
  return rows
}
