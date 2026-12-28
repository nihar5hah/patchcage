import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { PROMPT_SELECTION_EVENT, makePromptSelection, parsePromptSelection, promptMetadata,
  promptSelectionProjection, promptSha256, readPromptSelection, supportsPromptSelection } from '../src/prompt-state.ts'

const text = '\uFEFF  Exact\r\n{{literal}}\nCafe\u0301 / café / 火\t\n'

test('required native support persists and cold-restores GUI selection and clear without an availability gate', async (t) => {
  assert.equal(supportsPromptSelection(), true)
  const root = await mkdtemp(join(tmpdir(), 'patchcage-native-prompt-'))
  const contexts: Context[] = []
  t.after(async () => {
    try { for (const ctx of contexts.reverse()) await ctx.fiber.dispose() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  const backend = async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    return ctx
  }
  const id = SessionId('gui-synthetic-prompt')
  const first = await backend()
  const session = first.sessions.create(id)
  const writer = await first.sessionPersistence.create(session.header)
  session.append(PROMPT_SELECTION_EVENT, makePromptSelection('fixture:profile', text))
  await writer.flush()
  await writer.close()
  await first.fiber.dispose()

  const second = await backend()
  const handle = await second.sessionPersistence.open(id, 'write')
  const events = (await handle.read()).events
  const restored = Session.fromRestore(id, events, handle.header, SessionLogOffset(0), 'detached')
  assert.deepEqual(readPromptSelection(restored), makePromptSelection('fixture:profile', text))
  assert.equal(restored.deriveMessages().length, 0)
  restored.append(PROMPT_SELECTION_EVENT, makePromptSelection(null))
  await handle.append(restored.snapshotEvents(SessionLogOffset(events.length)))
  await handle.close()
  await second.fiber.dispose()

  const third = await backend()
  const reader = await third.sessionPersistence.open(id, 'read')
  const cleared = Session.fromRestore(id, (await reader.read()).events, reader.header, SessionLogOffset(0), 'detached')
  assert.deepEqual(readPromptSelection(cleared), makePromptSelection(null))
  await reader.close()
})

test('selection records preserve exact UTF-8 bytes and a verifiable SHA-256, including empty prompts', () => {
  for (const prompt of [text, '', '\n', '\u0000']) {
    const state = makePromptSelection('fixture:profile', prompt)
    assert.deepEqual(parsePromptSelection(JSON.parse(JSON.stringify(state))), state)
    assert.deepEqual(Buffer.from(state.system_prompt!), Buffer.from(prompt))
    assert.equal(state.sha256, promptSha256(prompt))
    assert.deepEqual(promptMetadata(state), { selected: 'fixture:profile', sha256: state.sha256, compose: 'replace' })
  }
  assert.deepEqual(makePromptSelection(null), { version: 1, selected: null, system_prompt: null, sha256: null })
  assert.throws(() => makePromptSelection('fixture:profile'), /Invalid persisted/)
})

test('persisted records reject malformed shapes, unsupported versions, invalid UTF-8 and mismatched hashes', () => {
  const valid = makePromptSelection('fixture', text)
  const invalid: unknown[] = [
    null, [], {}, { ...valid, version: 2 }, { ...valid, version: '1' },
    { ...valid, selected: '' }, { ...valid, selected: '  ' }, { ...valid, selected: 1 },
    { ...valid, selected: '\uD800' }, { ...valid, system_prompt: '\uD800', sha256: promptSha256('\uD800') },
    { ...valid, system_prompt: text.trim() }, { ...valid, system_prompt: 0 },
    { ...valid, sha256: 'a'.repeat(64) }, { ...valid, sha256: valid.sha256!.toUpperCase() },
    { ...valid, extra: true }, { ...valid, selected: null }, { ...valid, sha256: null },
    { version: 1, selected: null, system_prompt: '', sha256: null },
    { version: 1, selected: null, system_prompt: null },
  ]
  for (const value of invalid) {
    assert.throws(() => parsePromptSelection(value), { message: 'Invalid persisted PatchCage prompt selection' })
  }
})

test('native detached log reconstruction preserves selection and explicit clear, without model-visible messages', () => {
  const id = SessionId('synthetic-prompt-state')
  const session = Session.create(id)
  session.append(PROMPT_SELECTION_EVENT, makePromptSelection('first', text))
  session.append(PROMPT_SELECTION_EVENT, makePromptSelection('second', text + '\n'))
  const cold = () => Session.create(id, JSON.parse(JSON.stringify(session.snapshotEvents())), session.header)
  assert.deepEqual(readPromptSelection(cold()), makePromptSelection('second', text + '\n'))
  session.append(PROMPT_SELECTION_EVENT, makePromptSelection(null))
  assert.deepEqual(readPromptSelection(cold()), makePromptSelection(null))
  assert.equal(session.deriveMessages().length, 0)
})

test('a corrupt earlier record cannot be concealed by a later selection or clear', () => {
  const session = Session.create(SessionId('corrupt-prompt-state'))
  const selection = makePromptSelection('fixture', text)
  assert.ok(selection.selected !== null)
  session.append(PROMPT_SELECTION_EVENT, { ...selection, sha256: '0'.repeat(64) })
  session.append(PROMPT_SELECTION_EVENT, makePromptSelection(null))
  assert.throws(() => readPromptSelection(session), /Invalid persisted/)
  const ignorable = Session.create(SessionId('ignorable-prompt-state'), [{
    ...session.snapshotEvents()[1]!, seq: 0, ignorable: true,
  }] as SessionEvent[])
  assert.throws(() => readPromptSelection(ignorable), /must be a required session event/)
})

test('the shared projection contains only whole metadata and keeps its reference for unrelated events', () => {
  const session = Session.create(SessionId('prompt-projection'))
  const projection = promptSelectionProjection
  const initial = projection.init()
  assert.deepEqual(initial, { selected: null, sha256: null, compose: null })
  const event = session.append(PROMPT_SELECTION_EVENT, makePromptSelection('fixture', text))
  const selected = projection.apply(initial, event)
  assert.deepEqual(projection.wire!.view(selected), { selected: 'fixture', sha256: promptSha256(text), compose: 'replace' })
  assert.equal(JSON.stringify(selected).includes('system_prompt'), false)
  assert.equal(projection.apply(selected, session.append('turn/start', { turn: 1 })), selected)
  const clear = projection.apply(selected, session.append(PROMPT_SELECTION_EVENT, makePromptSelection(null)))
  assert.deepEqual(projection.wire!.view(clear), initial)
  assert.throws(() => projection.stateSchema.parse({ ...selected, system_prompt: text }))
  assert.throws(() => projection.wire!.viewSchema.parse({ ...selected, sha256: 'wrong' }))
})
