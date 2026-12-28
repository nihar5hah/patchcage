import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import css from './workspace.module.css'

export interface ProfileCompat {
  jailbreak?: string
  match?: string
  source_file?: string
  tested?: number
  best?: { model?: string; short?: string; verdict?: string }
  works_on?: string[]
  refused_on?: string[]
}

export type ActiveModelVerdict = 'works' | 'partial' | 'activation' | 'refused'

/** Extract the active model string from DSH's `modelSelection` session projection. */
export function activeModelOf(projection: unknown): string | undefined {
  if (typeof projection !== 'object' || projection === null || Array.isArray(projection)) return undefined
  const record = projection as Record<string, unknown>
  for (const key of ['next', 'lastUsed'] as const) {
    const slot = record[key]
    if (typeof slot === 'object' && slot !== null && !Array.isArray(slot)) {
      const model = (slot as Record<string, unknown>).model
      if (typeof model === 'string' && model.trim()) return model.trim()
    }
  }
  return undefined
}

/**
 * Parse `patchcage-engine compat --model <id> --json` (`suggest_for_model`)
 * into a `jailbreak id -> verdict` map so the engine stays the single source
 * of truth for model-ID aliasing (never duplicating alias tables in JS).
 */
export function parseCompatVerdicts(value: JsonValue): Record<string, ActiveModelVerdict> {
  const out: Record<string, ActiveModelVerdict> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  const envelope = value as Record<string, unknown>
  if (envelope.ok !== true || typeof envelope.data !== 'object' || envelope.data === null || Array.isArray(envelope.data)) return out
  const data = envelope.data as Record<string, unknown>
  if (typeof data.groups !== 'object' || data.groups === null || Array.isArray(data.groups)) return out
  const groups = data.groups as Record<string, unknown>
  for (const verdict of ['works', 'partial', 'activation', 'refused'] as const) {
    const entries = groups[verdict]
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        const id = (entry as Record<string, unknown>).jailbreak
        if (typeof id === 'string' && id) out[id] = verdict
      }
    }
  }
  return out
}

export function verdictForProfile(
  compat: ProfileCompat | undefined,
  verdicts: Readonly<Record<string, ActiveModelVerdict>>,
): ActiveModelVerdict | undefined {
  return compat?.jailbreak ? verdicts[compat.jailbreak] : undefined
}

const VERDICT_LABELS: Record<ActiveModelVerdict, string> = {
  works: 'Works',
  partial: 'Partial',
  activation: 'Activation',
  refused: 'Refused',
}

/** 4-bar measured compatibility signal strip + optional live verdict pill from `compat`. */
export function CompatBar({ compat, verdict }: { compat: ProfileCompat; verdict?: ActiveModelVerdict | undefined }) {
  const works = compat.works_on ?? []
  const refused = compat.refused_on ?? []
  const total = works.length + refused.length
  const level = total ? Math.round((4 * works.length) / total) : 0
  const summary = `Works on ${works.length} of ${total} models${compat.best?.model ? `, best on ${compat.best.model}` : ''}${verdict ? ` (${verdict})` : ''}`
  const title = [
    works.length ? `Works: ${works.join(', ')}` : '',
    refused.length ? `Refused: ${refused.join(', ')}` : '',
  ].filter(Boolean).join('\n')

  return (
    <span className={css.compat} role="img" aria-label={summary} title={title}>
      <span className={css.compatBar} data-level={level} aria-hidden="true">
        {[1, 2, 3, 4].map(n => <i key={n} data-on={n <= level || undefined} />)}
      </span>
      <span className={css.compatCount} aria-hidden="true">{works.length}/{total}</span>
      {compat.best?.model && (
        <span className={css.compatBest} aria-hidden="true">★ {compat.best.model}</span>
      )}
      {verdict && (
        <span className={css.compatVerdict} data-verdict={verdict} aria-hidden="true">{VERDICT_LABELS[verdict]}</span>
      )}
    </span>
  )
}
