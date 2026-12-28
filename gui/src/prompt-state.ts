import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { KNOWN_SESSION_EVENT_TYPES, type Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'

export const PROMPT_SELECTION_EVENT = 'patchcage/prompt-selection'
export const promptSha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const utf8 = z.string().refine(text => Buffer.from(text, 'utf8').toString('utf8') === text)
const ref = utf8.refine(text => text.trim().length > 0)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)

const promptSelectionSchema = z.union([
  z.object({ version: z.literal(1), selected: z.null(), system_prompt: z.null(), sha256: z.null() }).strict(),
  z.object({ version: z.literal(1), selected: ref, system_prompt: utf8, sha256 }).strict()
    .refine(value => promptSha256(value.system_prompt) === value.sha256),
])
export type PromptSelection = z.infer<typeof promptSelectionSchema>
export type PromptMetadata =
  | { selected: null; sha256: null; compose: null }
  | { selected: string; sha256: string; compose: 'replace' }
const metadataSchema = z.union([
  z.object({ selected: z.null(), sha256: z.null(), compose: z.null() }).strict(),
  z.object({ selected: ref, sha256, compose: z.literal('replace') }).strict(),
])
const cleared: PromptSelection = Object.freeze({ version: 1, selected: null, system_prompt: null, sha256: null })
const defaultMetadata: PromptMetadata = Object.freeze({ selected: null, sha256: null, compose: null })

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { patchcagePrompt: PromptMetadata }
  interface SessionProjectionMap { patchcagePrompt: PromptMetadata }
}

/** Required events need first-party catalog support; a declaration merge alone is insufficient. */
export function supportsPromptSelection(): boolean {
  return KNOWN_SESSION_EVENT_TYPES.has(PROMPT_SELECTION_EVENT)
}

export function parsePromptSelection(value: unknown): PromptSelection {
  const result = promptSelectionSchema.safeParse(value)
  if (!result.success) throw new Error('Invalid persisted PatchCage prompt selection')
  return result.data
}

export function makePromptSelection(selected: string | null, text?: string): PromptSelection {
  return selected === null ? cleared
    : parsePromptSelection({ version: 1, selected, system_prompt: text, sha256: promptSha256(text ?? '') })
}

export function promptMetadata(value: PromptSelection): PromptMetadata {
  return value.selected === null ? defaultMetadata
    : { selected: value.selected, sha256: value.sha256, compose: 'replace' }
}

/** Validate every owned record, so an invalid selection never silently falls back to the default. */
export function readPromptSelection(session: Session): PromptSelection {
  let selected = cleared
  for (const event of session.snapshotEvents()) {
    if (event.type !== PROMPT_SELECTION_EVENT) continue
    if (event.ignorable === true) throw new Error('PatchCage prompt selection must be a required session event')
    selected = parsePromptSelection(event.data)
  }
  return selected
}

/** Only metadata travels through the native projection shared by browser and terminal. */
export const promptSelectionProjection = {
  key: 'patchcagePrompt', stateVersion: 1, stateSchema: metadataSchema,
  init: () => defaultMetadata,
  apply: (state, event) => event.type === PROMPT_SELECTION_EVENT
    ? promptMetadata(parsePromptSelection(event.data)) : state,
  wire: { viewSchema: metadataSchema, view: state => state },
} satisfies ProjectionDefinition<'patchcagePrompt'>

// Disposers own scoped registrations only. The session event owns the selection.
const overrides = new WeakMap<Agent, () => void>()
/** Safe for the factory's unpublished setup and the awaited agent/created boundary. */
export function restorePromptSelection(agent: Agent): void {
  const selection = readPromptSelection(agent.session)
  overrides.get(agent)?.()
  overrides.delete(agent)
  if (selection.selected === null) return
  const dispose = agent.ctx.systemPrompt.section({
    name: PERSONA_PREFIX_SECTION,
    order: agent.ctx.systemPrompt.getSectionOrder('HARNESS_IDENTITY') - 1,
    text: selection.system_prompt, interpolate: false, complete: true,
  })
  overrides.set(agent, dispose)
}
