import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt, { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import UserQuestions, { type AskUserQuestionAnswer, type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { JobId } from '@deepseek-ai/dsh-jobs'
import LocalJobs from '../../../deepseek-harness/packages/jobs/jobs-local/lib/index.js'
import * as ToolJobs from '../../../deepseek-harness/packages/jobs/tool-jobs/lib/index.js'
import LlmRuntime, { LlmAdapter, ToolCallId, userAgent, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '../../../deepseek-harness/packages/llm/llm-pi-ai/lib/index.js'
import { SubprocessRuntime, scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { createScope, scopeOf } from '../../../deepseek-harness/packages/core/scope/lib/index.js'
import LocalSubprocessRuntime from '../../../deepseek-harness/packages/subprocess/subprocess-local/lib/index.js'
import { apply, createBackend, type ArtexAction, type ArtexArgs } from '../src/tools.ts'
import * as Workspace from '../src/workspace.ts'
import { resolveConfig } from '../src/config.ts'
import { PROMPT_SELECTION_EVENT, makePromptSelection, promptMetadata, promptSha256,
  readPromptSelection, restorePromptSelection, supportsPromptSelection } from '../src/prompt-state.ts'

const signal = new AbortController().signal
const digest = 'a'.repeat(64)
const fixture = fileURLToPath(new URL('./fixtures/engine.mjs', import.meta.url))
const expectedPrompt = 'Exact prompt.\n{{this stays literal}}\n'
const artexRoots: string[] = []
after(async () => { for (const root of artexRoots) await rm(root, { recursive: true, force: true }) })
type Reply = { stdout: string; stderr?: string; code?: number; lossy?: boolean }
class FixtureSubprocess extends SubprocessRuntime {
  specs: SubprocessSpawnSpec[] = []
  reply: (spec: SubprocessSpawnSpec) => Reply = () => ({ stdout: '[]' })
  constructor(ctx: Context) { super(ctx) }
  async resolveExecutable(command: string) { return command }
  async terminalEnvironment() { return { platform: 'posix' as const } }
  async spawnTerminal(): Promise<never> { throw new Error('No terminals in fixture tests') }
  spawn(spec: SubprocessSpawnSpec) {
    this.specs.push(spec)
    const reply = this.reply(spec)
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: Buffer.byteLength(text), lossy: reply.lossy ?? false }) })
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: reader(reply.stdout), stderr: reader(reply.stderr ?? '') },
      done: Promise.resolve({ exitCode: reply.code ?? 0, signal: null }),
      terminate() {}, async waitForExit() { return true },
    }
  }
}
class FixtureCredentials extends Service {
  values = new Map([['SELECTED_KEY', 'synthetic-selected-key']])
  record: { kind: 'api-key'; key: string } | { kind: 'grant'; payload: {} } | undefined
  constructor(ctx: Context) { super(ctx, 'credentials') }
  async resolve(ref: string) { const value = this.values.get(ref); return value ? { value, source: 'fixture' } : undefined }
  async readRecord() { return this.record }
}
class FixtureSettings extends Service {
  profile: Record<string, unknown> = { api: 'openai-completions', baseURL: 'https://fixture.invalid/v1', apiKeyEnv: 'SELECTED_KEY' }
  config: { providers?: Record<string, LlmPiAi.PiAiProviderProfile> }
  constructor(ctx: Context, config: { providers?: Record<string, LlmPiAi.PiAiProviderProfile> } = {}) { super(ctx, 'settings'); this.config = config }
  configure() { return () => {} }
  describe() { return [
    { ns: 'fixture-models', value: { providers: { fixture: this.profile } } },
    { ns: 'llm-pi-ai', value: { providers: this.config.providers ?? {} } },
  ] }
}
class FixtureAdapter extends LlmAdapter {
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
  async *stream(): AsyncGenerator<never> { throw new Error('Provider calls are forbidden in fixture tests') }
}
async function setup(local = false, config = {}, providers?: Record<string, LlmPiAi.PiAiProviderProfile>) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: 'Deployment prompt.' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(local ? LocalSubprocessRuntime : FixtureSubprocess)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(FixtureCredentials)
  await ctx.plugin(FixtureSettings, { providers })
  if (providers) await ctx.plugin(LlmPiAi, { providers })
  else {
    ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
    ctx.llm.registerConfigurableProviders([{ provider: 'fixture', displayName: 'Fixture', settingsNs: 'fixture-models', settingsPath: ['providers', 'fixture'] }])
  }
  await ctx.plugin({ apply, inject: ['tools', 'subprocess', 'llm', 'settings', 'credentials', 'systemPrompt', 'sessionProjections'] }, config)
  return ctx
}
function valueOf(result: Awaited<ReturnType<ToolRuntime['execute']>>) {
  const value = result.isError ? JSON.parse(result.error.message) : result.value
  assert.equal(typeof value?.ok, 'boolean', 'Expected a PatchCage result envelope')
  assert.equal(result.isError, value.ok === false, 'Native tool status must match the backend outcome')
  if (result.isError) {
    assert.equal(typeof value.error?.kind, 'string')
    assert.deepEqual(result.content, [{ type: 'text', text: `Error: ${result.error.message}` }])
  } else assert.ok('value' in result, 'Expected structured JSON value')
  return value
}
async function call(ctx: Context, name: string, args: Record<string, unknown> = {}, callSignal = signal) {
  const result = await ctx.tools.execute({ name, arguments: args, signal: callSignal, callId: ToolCallId('fixture-call') })
  return valueOf(result)
}

const taskArgs = { description: 'Inspect the explicit fixture target', goal: 'Report verified findings',
  name: 'Fixture investigation', timeout_seconds: 90, llm_profile_ids: [3, 7], reason: 'This needs autonomous exploration.' }
const artexUrl = 'https://fixture.invalid:8787'
const taskUrl = `${artexUrl}/function/tasks/detail?id=11`
const envelope = (action: string, data: Record<string, unknown>) => ({ ok: true, action, url: artexUrl, data })
const authReady = { reachable: true, ready: true, authenticated: true, llm_configured: true, managed_local: false }
const watchResponse = (status = 'done', extra: Record<string, unknown> = {}) => envelope('task-watch', {
  task_id: 11, task_url: taskUrl, task: { id: '11', status, ...extra }, terminal: ['done', 'failed', 'timeout'].includes(status), status,
  findings: { items: [], total: 0, page: 1, page_size: 20, truncated: false },
  results: { items: [{ id: '31', type: 'fact', summary: 'Investigation finished without findings.' }],
    total: 1, page: 1, size: 20, truncated: false }, next: `Task 11 is ${status}.`,
})
async function artexSetup(config = {}, options: { controller?: boolean; questions?: boolean; maxJobs?: number; root?: string; sessionId?: string } = {}) {
  const ctx = await setup(false, config)
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'patchcage-artex-storage-'))
  if (!options.root) artexRoots.push(root)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json', routes: {} })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentRegistry)
  if (options.questions !== false) await ctx.plugin(UserQuestions)
  await ctx.plugin(LocalJobs, { maxConcurrentJobsPerOwner: options.maxJobs ?? 10 })
  if (options.controller !== false) await ctx.plugin(ToolJobs)
  const fiber = await ctx.plugin(() => {})
  const id = SessionId(options.sessionId ?? 'artex-origin-chat')
  const notices: any[] = []
  let session = Session.create(id)
  let writer
  try {
    writer = await ctx.sessionPersistence.open(id, 'write')
    const restored = await writer.read()
    session = Session.fromRestore(id, restored.events, writer.header, writer.inheritedEventCount, restored.eventState)
  } catch { writer = await ctx.sessionPersistence.create(session.header) }
  const agent = { id, ctx: fiber.ctx, session, status: 'idle', options: {},
    inject: (message: unknown) => notices.push(message), followup: (message: unknown) => notices.push(message),
  } as unknown as Agent
  ctx.effect(() => ctx.sessions.enter(agent.session), 'fixture: durable chat')
  ctx.on('session/flush', session => session === agent.session ? writer.flush() : Promise.resolve())
  ctx.effect(() => () => writer.close(), 'fixture: session writer')
  await ctx.agents.register(agent)
  const subprocess = ctx.subprocess as FixtureSubprocess
  subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status') ? envelope('auth-status', authReady)
    : spec.argv.includes('task-create') ? envelope('task-create', { id: '11', status: 'pending' }) : watchResponse()) })
  const invoke = async (args: Record<string, unknown> = taskArgs, callSignal = signal) => ctx.tools.execute({
    name: 'artex_task_create', arguments: args, agent, signal: callSignal,
    callId: ToolCallId('artex-inner-call'), rootCallId: ToolCallId('artex-root-call'),
  })
  const answer = (value: AskUserQuestionAnswer = { answers: [{ id: 'use-artex', selected: ['Yes'] }] }) =>
    ctx.on('user-questions/request', async () => value)
  return { ctx, agent, notices, subprocess, invoke, answer, root }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 2500
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Fixture condition did not settle')
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}
async function collectArtex(ctx: Context, agent: Agent, rawId: string) {
  const id = JobId(rawId)
  await until(() => !['running', 'stopping'].includes(ctx.jobs.get(id, agent.id).status))
  const read = ctx.jobs.read(id, agent.id)
  assert.ok(read.result, 'Native job must keep its structured final result')
  return { ...read, result: JSON.parse(read.result) }
}
const savedArtexPath = (root: string, id = 'artex-origin-chat') => join(root, 'storage', 'patchcage_artex', 'sessions', `${id}.json`)
async function savedArtex(root: string) { return JSON.parse(await readFile(savedArtexPath(root), 'utf8')).record }
function rejectArtexWrites(ctx: Context, reject: (value: any) => boolean | Promise<boolean>) {
  const backend = ctx.storage.backend.get('json')
  const open = backend.kv!.open.bind(backend.kv)
  backend.kv!.open = async descriptor => {
    const unit = await open(descriptor)
    const put = unit.putRecord.bind(unit)
    unit.putRecord = async (table, key, value) => {
      if (await reject(value)) throw new Error('Synthetic storage failure')
      return put(table, key, value)
    }
    return unit
  }
}
async function pausedArtex() {
  const fixture = await artexSetup()
  fixture.answer()
  const normal = fixture.subprocess.reply
  fixture.subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(watchResponse('paused', { paused: true })) } : normal(spec)
  const started: any = valueOf(await fixture.invoke())
  await collectArtex(fixture.ctx, fixture.agent, started.data.job_id)
  return fixture
}

test('native task sidecars recover across Hosts, share concurrent opens, and close only on remote completion', async () => {
  const first = await pausedArtex()
  const root = first.root
  assert.equal((await savedArtex(root)).links[0].terminal, false)
  await first.ctx.fiber.dispose()
  const second = await artexSetup({}, { root })
  try {
    const backend = createBackend(second.ctx)
    const recovered: any[] = await Promise.all([backend.monitoring.recover(second.agent), backend.monitoring.recover(second.agent)])
    assert.deepEqual(recovered[0], recovered[1])
    assert.equal(recovered[0].data.jobs.length, 1)
    const complete = await collectArtex(second.ctx, second.agent, recovered[0].data.jobs[0])
    assert.equal(complete.result.data.data.status, 'done')
    assert.equal(second.subprocess.specs.length, 1)
    const argv = second.subprocess.specs[0]!.argv
    assert.equal(argv.includes('task-watch'), true)
    assert.equal(argv[argv.indexOf('--expected-api-url') + 1], artexUrl)
    assert.equal((await savedArtex(root)).links[0].terminal, true)
    assert.deepEqual((await backend.monitoring.recover(second.agent) as any).data.jobs, [])
    assert.equal(second.subprocess.specs.length, 1)
  } finally { await second.ctx.fiber.dispose() }
})

test('fork and unrelated chat identities do not adopt a saved task; changed Compose directories do no reads', async () => {
  const first = await pausedArtex()
  await first.ctx.fiber.dispose()
  for (const options of [{ root: first.root, sessionId: 'forked-chat' }, { root: first.root }]) {
    const next = await artexSetup(options.sessionId ? {} : { artexDir: '/different/deployment' }, options)
    try {
      const recovered: any = await createBackend(next.ctx).monitoring.recover(next.agent)
      assert.equal(recovered.ok, true)
      assert.deepEqual(recovered.data.jobs, [])
      assert.deepEqual(recovered.data.mismatched, options.sessionId ? [] : [11])
      assert.equal(next.subprocess.specs.length, 0)
    } finally { await next.ctx.fiber.dispose() }
  }
})

test('explicit adoption validates once without readiness or LLM setup, and the bounded default creates no subscription', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  try {
    const bounded: any = await call(ctx, 'artex_task_watch', { task_id: 11, wait_seconds: 0 })
    assert.equal(bounded.ok, true)
    assert.equal(ctx.jobs.list(agent.id).length, 0)
    assert.deepEqual((await createBackend(ctx).monitoring.recover(agent) as any).data.jobs, [])
    const started: any = await createBackend(ctx).monitoring.monitor(agent, 11)
    const completed = await collectArtex(ctx, agent, started.data.job_id)
    assert.equal(completed.result.task_id, 11)
    assert.equal((await savedArtex(root)).links.length, 1)
    assert.ok(subprocess.specs.every(spec => spec.argv.includes('task-watch')))
    assert.equal(subprocess.specs.length, 2)
  } finally { await ctx.fiber.dispose() }
})

test('creation and recovery preserve bridge API spelling, default ports, and base paths in the URL guard', async () => {
  const { ctx, agent, subprocess, invoke, answer, root } = await artexSetup()
  try {
    const apiUrl = 'HTTPS://Fixture.invalid:443/artex/'
    answer()
    subprocess.reply = spec => ({ stdout: JSON.stringify({
      ...(spec.argv.includes('auth-status') ? envelope('auth-status', authReady)
        : spec.argv.includes('task-create') ? envelope('task-create', { id: '11' }) : watchResponse('paused', { paused: true })),
      url: apiUrl,
    }) })
    const backend = createBackend(ctx)
    const created: any = valueOf(await invoke())
    await collectArtex(ctx, agent, created.data.job_id)
    assert.equal((await savedArtex(root)).links[0].apiUrl, apiUrl.slice(0, -1))
    const recovered: any = await backend.monitoring.recover(agent)
    await collectArtex(ctx, agent, recovered.data.jobs[0])
    for (const spec of subprocess.specs.filter(spec => spec.argv.includes('task-watch'))) {
      assert.equal(spec.argv[spec.argv.indexOf('--expected-api-url') + 1], apiUrl.slice(0, -1))
    }
  } finally { await ctx.fiber.dispose() }
})

test('unreachable, unauthorized, missing, and malformed adoption never save a link or mutate ARTEX', async () => {
  for (const reply of [
    { stdout: '{}', code: 1 }, { stdout: '{"error":"Unauthorized"}', code: 1 },
    { stdout: '{"error":"not found"}', code: 1 },
    { stdout: JSON.stringify({ ...watchResponse(), data: { ...watchResponse().data, terminal: 'yes' } }) },
    { stdout: JSON.stringify({ ...watchResponse(), data: { ...watchResponse().data, task_id: 12 } }) },
  ]) {
    const { ctx, agent, subprocess } = await artexSetup()
    try {
      subprocess.reply = () => reply
      const started: any = await createBackend(ctx).monitoring.monitor(agent, 11)
      const completed = await collectArtex(ctx, agent, started.data.job_id)
      assert.equal(completed.job.status, 'failed')
      assert.deepEqual((await createBackend(ctx).monitoring.recover(agent) as any).data.jobs, [])
      assert.equal(subprocess.specs.length, 1)
      assert.equal(subprocess.specs[0]!.argv.includes('task-watch'), true)
    } finally { await ctx.fiber.dispose() }
  }
})

test('monitor admission rejects missing controllers and full owners before bridge work', async () => {
  for (const options of [{ controller: false }, { maxJobs: 1 }]) {
    const { ctx, agent, subprocess } = await artexSetup({}, options)
    let release: (() => void) | undefined
    try {
      if (options.maxJobs === 1) ctx.jobs.start({ kind: 'bash', label: 'Synthetic capacity holder', owner: agent.id,
        run: () => ({ done: new Promise(resolve => { release = () => resolve({ status: 'completed' }) }), cancel: () => release?.() }) })
      const started = await createBackend(ctx).monitoring.monitor(agent, 11)
      assert.equal(started.ok, false)
      assert.equal(subprocess.specs.length, 0)
    } finally { release?.(); await ctx.fiber.dispose() }
  }
})

test('archived native sessions do not recover or adopt tasks', async () => {
  const first = await pausedArtex()
  await first.ctx.fiber.dispose()
  const { ctx, agent, subprocess } = await artexSetup({}, { root: first.root })
  try {
    await ctx.sessions.flush(agent.session)
    await ctx.plugin(WorkspaceRegistry)
    await ctx.workspaceRegistry.archiveSession(agent.id)
    const backend = createBackend(ctx)
    assert.equal((await backend.monitoring.recover(agent)).ok, false)
    assert.equal((await backend.monitoring.monitor(agent, 11)).ok, false)
    assert.equal(subprocess.specs.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('recovery and adoption reuse the creation-owned monitor, and explicit adoption re-enables a stopped task', async () => {
  const { ctx, agent, subprocess, invoke, answer, root } = await artexSetup()
  try {
    answer()
    const normal = subprocess.reply
    subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(watchResponse('running')) } : normal(spec)
    const created: any = valueOf(await invoke())
    const id = JobId(created.data.job_id)
    await until(() => ctx.jobs.get(id, agent.id).progress?.includes(': running') === true)
    const backend = createBackend(ctx)
    const recovered: any = await backend.monitoring.recover(agent)
    assert.deepEqual(recovered.data.jobs, [id])
    const adopted: any = await backend.monitoring.monitor(agent, 11)
    const completed = await collectArtex(ctx, agent, adopted.data.job_id)
    assert.equal(completed.result.data.monitor_job_id, id)
    assert.equal(ctx.jobs.list(agent.id).filter(job => ['running', 'stopping'].includes(job.status)).length, 1)
    await backend.monitoring.stop(agent, 11)
    await ctx.jobs.wait(id, 1000, agent.id)
    assert.deepEqual((await backend.monitoring.recover(agent) as any).data.jobs, [])
    const enabled: any = await backend.monitoring.monitor(agent, 11)
    await until(() => ctx.jobs.get(JobId(enabled.data.job_id), agent.id).progress?.includes(': running') === true)
    assert.equal((await savedArtex(root)).links[0].enabled, true)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 1)
  } finally { await ctx.fiber.dispose() }
})

test('Stop during adoption rejects the earlier read before it can save or recover a subscription', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  let release!: () => void
  try {
    const spawn = subprocess.spawn.bind(subprocess)
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
    subprocess.spawn = spec => {
      const handle = spawn(spec)
      return { ...handle, done: new Promise(resolve => { release = () => resolve({ exitCode: 0, signal: null }) }) }
    }
    const backend = createBackend(ctx)
    const started: any = await backend.monitoring.monitor(agent, 11)
    await until(() => subprocess.specs.length === 1)
    assert.equal((await backend.monitoring.stop(agent, 11)).ok, true)
    release()
    await ctx.jobs.wait(JobId(started.data.job_id), 1000, agent.id)
    assert.deepEqual((await savedArtex(root)).links, [])
    assert.deepEqual((await backend.monitoring.recover(agent) as any).data.jobs, [])
    assert.equal(subprocess.specs.length, 1)
  } finally { release?.(); await ctx.fiber.dispose() }
})

test('saved links defer at native capacity and retry only on exact-owner settlement', async () => {
  const first = await pausedArtex()
  await first.ctx.fiber.dispose()
  const { ctx, agent, subprocess } = await artexSetup({}, { root: first.root, maxJobs: 1 })
  let release!: (outcome: { status: 'completed' }) => void
  try {
    const blocking = ctx.jobs.start({ kind: 'bash', label: 'Synthetic capacity holder', owner: agent.id,
      run: () => ({ done: new Promise(resolve => { release = resolve }), cancel: () => release({ status: 'completed' }) }) })
    const recovered: any = await createBackend(ctx).monitoring.recover(agent)
    assert.deepEqual(recovered.data.deferred, [11])
    assert.equal(subprocess.specs.length, 0)
    const unowned = ctx.jobs.start({ kind: 'bash', label: 'Unowned fixture', run: () => ({ done: Promise.resolve({ status: 'completed' }), cancel() {} }) })
    await ctx.jobs.wait(unowned, 1000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(subprocess.specs.length, 0)
    release({ status: 'completed' })
    await ctx.jobs.wait(blocking, 1000, agent.id)
    await until(() => subprocess.specs.length === 1)
    const monitored = ctx.jobs.list(agent.id).find(job => job.kind === 'artex')!
    await collectArtex(ctx, agent, monitored.id)
    assert.equal(subprocess.specs[0]!.argv.includes('task-watch'), true)
  } finally { release?.({ status: 'completed' }); await ctx.fiber.dispose() }
})

test('failed recovery reads retain linkage and retry on reopening instead of unrelated settlement', async () => {
  const first = await pausedArtex()
  await first.ctx.fiber.dispose()
  const { ctx, agent, subprocess } = await artexSetup({}, { root: first.root })
  try {
    subprocess.reply = () => ({ stdout: '{}', code: 1 })
    const backend = createBackend(ctx)
    const recovered: any = await backend.monitoring.recover(agent)
    await collectArtex(ctx, agent, recovered.data.jobs[0])
    const other = ctx.jobs.start({ kind: 'bash', label: 'Other work', owner: agent.id,
      run: () => ({ done: Promise.resolve({ status: 'completed' }), cancel() {} }) })
    await ctx.jobs.wait(other, 1000, agent.id)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(subprocess.specs.length, 1)
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse()) })
    const retried: any = await backend.monitoring.recover(agent)
    await collectArtex(ctx, agent, retried.data.jobs[0])
    assert.equal(subprocess.specs.length, 2)
  } finally { await ctx.fiber.dispose() }
})

test('Stop monitoring is durable before acknowledgement and shutdown keeps enabled links recoverable', async () => {
  for (const stop of [false, true]) {
    const first = await artexSetup()
    try {
      first.subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
      const started: any = await createBackend(first.ctx).monitoring.monitor(first.agent, 11)
      await until(() => first.ctx.jobs.get(JobId(started.data.job_id), first.agent.id).progress?.includes(': running') === true)
      if (stop) {
        assert.equal((await createBackend(first.ctx).monitoring.stop(first.agent, 11)).ok, true)
        assert.equal((await savedArtex(first.root)).links[0].enabled, false)
      }
    } finally { await first.ctx.fiber.dispose() }
    const next = await artexSetup({}, { root: first.root })
    try {
      const recovered: any = await createBackend(next.ctx).monitoring.recover(next.agent)
      assert.equal(recovered.data.jobs.length, stop ? 0 : 1)
      if (!stop) await collectArtex(next.ctx, next.agent, recovered.data.jobs[0])
      assert.equal(next.subprocess.specs.length, stop ? 0 : 1)
    } finally { await next.ctx.fiber.dispose() }
  }
})

test('an immediate native kill of a recovered job suppresses recovery even before its producer polls', async () => {
  const first = await pausedArtex()
  await first.ctx.fiber.dispose()
  const second = await artexSetup({}, { root: first.root })
  try {
    const backend = createBackend(second.ctx)
    const recovered: any = await backend.monitoring.recover(second.agent)
    second.ctx.jobs.kill(JobId(recovered.data.jobs[0]), second.agent.id)
    await second.ctx.jobs.wait(JobId(recovered.data.jobs[0]), 1000, second.agent.id)
    const again: any = await backend.monitoring.recover(second.agent)
    assert.deepEqual(again.data.jobs, [])
  } finally { await second.ctx.fiber.dispose() }
  const third = await artexSetup({}, { root: first.root })
  try { assert.deepEqual((await createBackend(third.ctx).monitoring.recover(third.agent) as any).data.jobs, []) }
  finally { await third.ctx.fiber.dispose() }
})

test('failed repeat admission or failed Stop does not discard a later native kill opt-out', async () => {
  for (const failedStop of [false, true]) {
    const { ctx, agent, subprocess, root } = await artexSetup({}, { maxJobs: 1 })
    let rejectStop = false
    try {
      rejectArtexWrites(ctx, value => rejectStop && value.links.some((link: any) => !link.enabled))
      subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
      const backend = createBackend(ctx)
      const started: any = await backend.monitoring.monitor(agent, 11)
      const id = JobId(started.data.job_id)
      await until(() => ctx.jobs.get(id, agent.id).progress?.includes(': running') === true)
      rejectStop = failedStop
      assert.equal((await (failedStop ? backend.monitoring.stop(agent, 11) : backend.monitoring.monitor(agent, 11))).ok, false)
      rejectStop = false
      ctx.jobs.kill(id, agent.id)
      await ctx.jobs.wait(id, 1000, agent.id)
    } finally { await ctx.fiber.dispose() }
    assert.equal((await savedArtex(root)).links[0].enabled, false)
  }
})

test('Stop before creation confirms its task ID remains saved after that late response', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  let release!: () => void
  let created: Promise<unknown> | undefined
  try {
    const spawn = subprocess.spawn.bind(subprocess)
    subprocess.spawn = spec => {
      const handle = spawn(spec)
      return spec.argv.includes('task-create') ? { ...handle,
        done: new Promise(resolve => { release = () => resolve({ exitCode: 0, signal: null }) }) } : handle
    }
    const backend = createBackend(ctx)
    created = backend.monitoring.create(agent, taskArgs, signal)
    await until(() => subprocess.specs.some(spec => spec.argv.includes('task-create')))
    assert.equal((await backend.monitoring.stop(agent, 11)).ok, true)
    release()
    await created
  } finally { release?.(); await created; await ctx.fiber.dispose() }
  assert.equal((await savedArtex(root)).links[0].enabled, false)
})

test('an older Stop write cannot cancel a newer explicit Monitor request', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  let release!: () => void
  let held = false
  let holdStop = false
  let stopping: Promise<unknown> | undefined
  try {
    rejectArtexWrites(ctx, value => holdStop && value.links.some((link: any) => !link.enabled)
      ? new Promise(resolve => { held = true; release = () => resolve(false) }) : false)
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('paused', { paused: true })) })
    const backend = createBackend(ctx)
    const initial: any = await backend.monitoring.monitor(agent, 11)
    await collectArtex(ctx, agent, initial.data.job_id)
    holdStop = true
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
    stopping = backend.monitoring.stop(agent, 11)
    await until(() => held)
    const adopted: any = await backend.monitoring.monitor(agent, 11)
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    release()
    await stopping
    const id = JobId(adopted.data.job_id)
    await until(() => ctx.jobs.get(id, agent.id).status !== 'running' || ctx.jobs.get(id, agent.id).progress?.includes(': running') === true)
    assert.equal(ctx.jobs.get(id, agent.id).status, 'running')
    assert.equal((await savedArtex(root)).links[0].enabled, true)
    assert.deepEqual((await backend.monitoring.recover(agent) as any).data.jobs, [id])
  } finally { release?.(); await stopping; await ctx.fiber.dispose() }
})

test('Monitor rejects a provisional adoption invalidated by Stop until that job settles', async () => {
  for (const pendingStop of [false, true]) {
    const { ctx, agent, subprocess, root } = await artexSetup()
    let releaseRead!: () => void
    let releaseStop!: () => void
    let heldStop = false
    let holdStop = false
    let stopping: Promise<unknown> | undefined
    try {
      rejectArtexWrites(ctx, value => holdStop && value.links.some((link: any) => !link.enabled)
        ? new Promise(resolve => { heldStop = true; releaseStop = () => resolve(false) }) : false)
      subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('paused', { paused: true })) })
      const backend = createBackend(ctx)
      const initial: any = await backend.monitoring.monitor(agent, 11)
      await collectArtex(ctx, agent, initial.data.job_id)
      const spawn = subprocess.spawn.bind(subprocess)
      subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
      subprocess.spawn = spec => ({ ...spawn(spec),
        done: new Promise(resolve => { releaseRead = () => resolve({ exitCode: 0, signal: null }) }) })
      const interrupted: any = await backend.monitoring.monitor(agent, 11)
      await until(() => subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length === 2)
      holdStop = pendingStop
      stopping = backend.monitoring.stop(agent, 11)
      if (pendingStop) await until(() => heldStop)
      else await stopping
      const retried: any = await backend.monitoring.monitor(agent, 11)
      assert.equal(retried.ok, false, 'An invalidated adoption is not a successful Monitor request')
      assert.match(retried.error.message, /retry/i)
      releaseStop?.(); await stopping
      releaseRead()
      await ctx.jobs.wait(JobId(interrupted.data.job_id), 1000, agent.id)
      assert.equal((await savedArtex(root)).links[0].enabled, false)
    } finally { releaseStop?.(); releaseRead?.(); await stopping; await ctx.fiber.dispose() }
  }
})

test('native kill while adoption saves its link persists suppression after the write', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  let release!: () => void
  let held = false
  try {
    rejectArtexWrites(ctx, value => value.links.some((link: any) => link.enabled)
      ? new Promise(resolve => { held = true; release = () => resolve(false) }) : false)
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
    const started: any = await createBackend(ctx).monitoring.monitor(agent, 11)
    await until(() => held)
    const id = JobId(started.data.job_id)
    ctx.jobs.kill(id, agent.id)
    release()
    await ctx.jobs.wait(id, 1000, agent.id)
  } finally { release?.(); await ctx.fiber.dispose() }
  assert.equal((await savedArtex(root)).links[0].enabled, false)
})

test('creation reserves the monitor while adoption is saving and the adoption reuses that winner', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  let releaseCreate!: () => void
  let releaseAdopt!: () => void
  let heldCreate = false
  let heldAdopt = false
  try {
    rejectArtexWrites(ctx, value => {
      if (!value.links.length) return false
      if (!heldCreate) return new Promise(resolve => { heldCreate = true; releaseCreate = () => resolve(false) })
      if (!heldAdopt) return new Promise(resolve => { heldAdopt = true; releaseAdopt = () => resolve(false) })
      return false
    })
    answer()
    const normal = subprocess.reply
    subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(watchResponse('running')) } : normal(spec)
    const created: any = valueOf(await invoke())
    await until(() => heldCreate)
    const adopted: any = await createBackend(ctx).monitoring.monitor(agent, 11)
    await until(() => subprocess.specs.some(spec => spec.argv.includes('task-watch')))
    releaseCreate()
    await until(() => heldAdopt)
    const id = JobId(created.data.job_id)
    await until(() => ctx.jobs.get(id, agent.id).progress?.includes(': running') === true)
    releaseAdopt()
    const adoptionId = JobId(adopted.data.job_id)
    await until(() => ctx.jobs.get(adoptionId, agent.id).status !== 'running' || ctx.jobs.get(adoptionId, agent.id).progress?.includes(': running') === true)
    assert.equal(ctx.jobs.list(agent.id).filter(job => ['running', 'stopping'].includes(job.status)).length, 1)
    const finished = await collectArtex(ctx, agent, adoptionId)
    assert.equal(finished.result.data.monitor_job_id, id)
  } finally { releaseCreate?.(); releaseAdopt?.(); await ctx.fiber.dispose() }
})

test('creation writes pending and confirmed identities durably and never retries a failed checkpoint', async () => {
  for (const failConfirmed of [false, true]) {
    const { ctx, agent, subprocess, invoke, answer, root } = await artexSetup()
    try {
      rejectArtexWrites(ctx, value => failConfirmed ? value.links.length > 0 : value.pending.length > 0)
      answer()
      const started: any = valueOf(await invoke())
      const finished = await collectArtex(ctx, agent, started.data.job_id)
      assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, failConfirmed ? 1 : 0)
      assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length, 0)
      if (failConfirmed) {
        assert.equal(finished.result.task_id, 11)
        assert.equal(finished.result.data.recovery_saved, false)
        assert.equal((await savedArtex(root)).pending.length, 1)
        const recovered: any = await createBackend(ctx).monitoring.recover(agent)
        assert.equal(recovered.data.uncertain_creations, 1)
      }
    } finally { await ctx.fiber.dispose() }
  }
})

test('Stop write failure never claims durable suppression or cancels the running monitor', async () => {
  const { ctx, agent, subprocess, root } = await artexSetup()
  let failStop = false
  try {
    rejectArtexWrites(ctx, value => failStop && value.links.some((link: any) => !link.enabled))
    subprocess.reply = () => ({ stdout: JSON.stringify(watchResponse('running')) })
    const started: any = await createBackend(ctx).monitoring.monitor(agent, 11)
    await until(() => ctx.jobs.get(JobId(started.data.job_id), agent.id).progress?.includes(': running') === true)
    failStop = true
    const result: any = await createBackend(ctx).monitoring.stop(agent, 11)
    assert.equal(result.ok, false)
    assert.equal(result.error.kind, 'persistence')
    assert.equal((await savedArtex(root)).links[0].enabled, true)
    assert.equal(ctx.jobs.get(JobId(started.data.job_id), agent.id).status, 'running')
  } finally { await ctx.fiber.dispose() }
})

test('chat-first backend surface metadata is cached, validated, and never calls the bridge', async () => {
  const keys = ['PATCHCAGE_ARTEX_URL', 'ARTEX_URL'] as const
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  const ctx = await setup()
  try {
    const backend = createBackend(ctx)
    const subprocess = ctx.subprocess as FixtureSubprocess
    assert.deepEqual(backend.surface(), { ok: true, data: { artexUrl: 'http://127.0.0.1:8787/' } })
    assert.equal(subprocess.specs.length, 0)
    process.env.ARTEX_URL = 'https://fixture.invalid/explicit/'
    assert.deepEqual(backend.surface(), { ok: true, data: { artexUrl: process.env.ARTEX_URL } })
    subprocess.reply = () => ({ stdout: JSON.stringify(envelope('auth-status', authReady)) })
    await backend.artex('auth-status', {}, signal)
    assert.deepEqual(backend.surface(), { ok: true, data: { artexUrl: artexUrl + '/' } })
    process.env.PATCHCAGE_ARTEX_URL = 'https://browser.invalid/original/'
    assert.deepEqual(backend.surface(), { ok: true, data: { artexUrl: process.env.PATCHCAGE_ARTEX_URL } })
    for (const invalid of ['javascript:alert(1)', 'http://user:secret@localhost/', 'http://localhost/?token=secret', 'http://localhost/#secret', '']) {
      process.env.PATCHCAGE_ARTEX_URL = invalid
      const surface = backend.surface()
      assert.equal(surface.ok, false)
      assert.ok(!JSON.stringify(surface).includes('secret'))
    }
    assert.equal(subprocess.specs.length, 1)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    await ctx.fiber.dispose()
  }
})

test('chat-first Yes starts a managed deployment once inside the admitted native job, then creates once', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    const actions: string[] = []
    subprocess.reply = spec => {
      const action = ['auth-status', 'start', 'task-create', 'task-watch'].find(value => spec.argv.includes(value))!
      actions.push(action)
      // Native jobs validate admission before run(), then publish before its first await resumes.
      if (actions.length > 1) assert.equal(ctx.jobs.list(agent.id).length, 1)
      return { stdout: JSON.stringify(action === 'auth-status'
        ? envelope(action, actions.includes('start') ? authReady : { ...authReady, reachable: false, managed_local: true })
        : action === 'start' ? { compose_dir: '/fixture/artex' }
          : action === 'task-create' ? envelope(action, { id: '11' }) : watchResponse()) }
    }
    const started = valueOf(await invoke()) as any
    const completed = await collectArtex(ctx, agent, started.data.job_id)
    assert.equal(completed.job.status, 'completed', JSON.stringify(completed))
    assert.deepEqual(actions, ['auth-status', 'start', 'auth-status', 'task-create', 'task-watch'])
  } finally { await ctx.fiber.dispose() }
})

test('chat-first direct task creation and explicit Start share readiness without creating extra jobs', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status')
      ? envelope('auth-status', authReady) : envelope('task-create', { id: '11' })) })
    const backend = createBackend(ctx)
    assert.equal((await backend.artex('start', {}, signal)).ok, true)
    assert.equal((await backend.artex('task-create', taskArgs, signal)).ok, true)
    assert.deepEqual(subprocess.specs.map(spec => spec.argv.find(arg => ['auth-status', 'start', 'task-create'].includes(arg))),
      ['auth-status', 'auth-status', 'task-create'])
  } finally { await ctx.fiber.dispose() }
})

test('chat-first readiness rejects unavailable overrides and malformed ownership without starting Compose', async () => {
  const ctx = await setup()
  try {
    const backend = createBackend(ctx)
    const subprocess = ctx.subprocess as FixtureSubprocess
    for (const metadata of [false, undefined, 'true']) {
      subprocess.reply = () => ({ stdout: JSON.stringify(envelope('auth-status', { ...authReady, reachable: false,
        managed_local: metadata })) })
      assert.equal((await backend.artex('task-create', taskArgs, signal)).ok, false)
    }
    assert.equal(subprocess.specs.length, 3)
    assert.ok(subprocess.specs.every(spec => spec.argv.includes('auth-status')))
  } finally { await ctx.fiber.dispose() }
})

test('chat-first readiness has one absolute startup deadline and creates nothing when it expires', async () => {
  const ctx = await setup(false, { lifecycleTimeoutMs: 30 })
  try {
    const backend = createBackend(ctx)
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status')
      ? envelope('auth-status', { ...authReady, reachable: false, managed_local: true }) : {}) })
    const result = await backend.artex('task-create', taskArgs, signal)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error.kind, 'timeout')
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('start')).length, 1)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 0)
    subprocess.specs.length = 0
    assert.equal((await backend.artex('start', {}, AbortSignal.abort())).ok, false)
    assert.equal(subprocess.specs.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('workspace Create Task keeps its direct result and saves a native monitor without another question', async () => {
  const { ctx, agent, subprocess } = await artexSetup()
  try {
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(Workspace)
    let questions = 0
    ctx.on('user-questions/request', async () => { questions++; return { answers: [] } })
    const result = await ctx.commands.execute(agent, '/patchcage ' + JSON.stringify({
      action: 'artex', operation: 'task-create', description: taskArgs.description, goal: taskArgs.goal,
    }), [], signal)
    assert.equal(result?.result.kind, 'success')
    const value = JSON.parse(result!.result.text!)
    assert.equal(value.ok, true)
    assert.equal(value.data.data.id, '11')
    assert.equal(value.data.recovery_saved, true)
    assert.equal(typeof value.data.monitor_job_id, 'string')
    await collectArtex(ctx, agent, value.data.monitor_job_id)
    assert.deepEqual(subprocess.specs.map(spec => ['auth-status', 'task-create', 'task-watch'].find(action => spec.argv.includes(action))),
      ['auth-status', 'task-create', 'task-watch'])
    assert.equal(questions, 0)
    assert.equal(ctx.jobs.list(agent.id).length, 1)
  } finally { await ctx.fiber.dispose() }
})

test('chat-first blocking readiness and startup calls share cancellation and an absolute deadline', async () => {
  for (const blocked of ['auth-status', 'start']) for (const cancel of [false, true]) {
    const ctx = await setup(false, { lifecycleTimeoutMs: 50, timeoutMs: 1000 })
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const subprocess = ctx.subprocess as FixtureSubprocess
      subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status')
        ? envelope('auth-status', { ...authReady, reachable: false, managed_local: true }) : {}) })
      const spawn = subprocess.spawn.bind(subprocess)
      let terminated = false
      subprocess.spawn = spec => {
        const handle = spawn(spec)
        if (!spec.argv.includes(blocked)) return handle
        return { ...handle, terminate() { terminated = true },
          done: new Promise(resolve => spec.signal!.addEventListener('abort',
            () => resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true })),
        }
      }
      if (cancel) timer = setTimeout(() => controller.abort(), 10)
      const started = Date.now()
      const result = await createBackend(ctx).artex('task-create', taskArgs, controller.signal)
      assert.ok(Date.now() - started < 500, 'Readiness must not receive a new budget per command')
      assert.equal(result.ok, false)
      if (!result.ok) assert.equal(result.error.kind, cancel ? 'aborted' : 'timeout')
      assert.equal(terminated, true)
      assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 0)
      assert.equal(subprocess.specs.filter(spec => spec.argv.includes('start')).length, blocked === 'start' ? 1 : 0)
    } finally { clearTimeout(timer); await ctx.fiber.dispose() }
  }
})

test('chat-first malformed readiness URLs never start or create a task and never enter surface metadata', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    for (const url of [undefined, 'http://user:secret@localhost/', 'http://localhost/?token=secret', 'javascript:alert(1)']) {
      subprocess.reply = () => ({ stdout: JSON.stringify({ ...envelope('auth-status', authReady), url }) })
      const result = await createBackend(ctx).artex('task-create', taskArgs, signal)
      assert.equal(result.ok, false)
      assert.ok(!JSON.stringify(result).includes('secret'))
    }
    assert.ok(subprocess.specs.every(spec => spec.argv.includes('auth-status')))
    assert.ok(!JSON.stringify(createBackend(ctx).surface()).includes('secret'))
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX choice stays pending without a tool deadline or any child; exact Yes starts one owned job', async () => {
  const { ctx, agent, notices, subprocess, invoke } = await artexSetup({ timeoutMs: 5 })
  try {
    let request: AskUserQuestionRequest | undefined
    let reply!: (value: AskUserQuestionAnswer) => void
    ctx.on('user-questions/request', pending => { request = pending; return new Promise(resolve => { reply = resolve }) })
    const pending = invoke()
    await until(() => request !== undefined)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(subprocess.specs.length, 0)
    assert.equal(ctx.jobs.list(agent.id).length, 0)
    assert.equal(request!.agent, agent)
    assert.equal(request!.signal!.aborted, false)
    const question = request!.questions[0]!
    assert.equal(question.question, 'Use ARTEX for this')
    assert.equal(question.multiSelect, false)
    assert.deepEqual(question.options, [{ label: 'Yes' }, { label: 'No' }])
    assert.deepEqual(JSON.parse(question.detail!), taskArgs)
    reply({ answers: [{ id: question.id, selected: ['Yes'] }] })
    const result: any = valueOf(await pending)
    assert.equal(result.ok, true)
    const completed = await collectArtex(ctx, agent, result.data.job_id)
    assert.equal(completed.job.owner, agent.id)
    assert.equal(completed.job.kind, 'artex')
    assert.equal(completed.job.status, 'completed')
    assert.equal(completed.result.task_id, 11)
    assert.equal(completed.result.task_url, taskUrl)
    assert.deepEqual(completed.result.data, watchResponse())
    assert.equal(completed.result.data.data.findings.total, 0)
    assert.equal(completed.result.data.data.results.items.length, 1)
    assert.match(completed.chunks.map(chunk => chunk.text).join(''), /ARTEX task 11 created\.[\s\S]*https:\/\/fixture.invalid:8787\/function\/tasks\/detail\?id=11/)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 1)
    const create = subprocess.specs.find(spec => spec.argv.includes('task-create'))!
    assert.ok(!create.argv.includes('--reason'))
    assert.ok(!create.argv.includes(taskArgs.reason))
    assert.deepEqual(subprocess.specs.map(spec => ['auth-status', 'task-create', 'task-watch'].find(action => spec.argv.includes(action))),
      ['auth-status', 'task-create', 'task-watch'])
    const registered = agent.session.snapshotEvents().find(event => event.type === 'job/registered')
    assert.deepEqual(registered?.data.toolCall, { callId: 'artex-inner-call', rootCallId: 'artex-root-call' })
    assert.equal(notices.length, 1)
    assert.equal(notices[0].source.kind, 'tool-jobs')
    assert.match(notices[0].content[0].text, new RegExp(result.data.job_id))
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX rejects No, custom text, multiple selections, missing answers, and mismatched question IDs without any bridge call', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    for (const answers of [
      [{ id: 'use-artex', selected: ['No'] }], [{ id: 'use-artex', selected: [], custom: 'Yes' }],
      [{ id: 'use-artex', selected: ['Yes'], custom: '' }], [{ id: 'use-artex', selected: ['yes'] }],
      [{ id: 'use-artex', selected: ['Yes', 'No'] }], [{ id: 'use-artex', selected: [] }], [],
      [{ id: 'wrong', selected: ['Yes'] }], [{ id: 'use-artex', selected: ['Yes'] }, { id: 'extra', selected: ['Yes'] }],
    ]) {
      const dispose = answer({ answers })
      assert.equal((valueOf(await invoke()) as any).ok, false)
      dispose()
    }
    assert.equal(subprocess.specs.length, 0)
    assert.equal(ctx.jobs.list(agent.id).length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX missing question service, answerer, live agent, or cancelled question makes zero bridge calls', async () => {
  for (const questions of [true, false]) {
    const { ctx, agent, subprocess, invoke } = await artexSetup({}, { questions })
    try {
      assert.equal((valueOf(await invoke()) as any).error.kind, 'unavailable')
      assert.equal((await call(ctx, 'artex_task_create', taskArgs) as any).error.kind, 'unavailable')
      if (questions) {
        let asking = false
        ctx.on('user-questions/request', request => new Promise((_resolve, reject) => {
          asking = true
          request.signal!.addEventListener('abort', () => reject(new Error('Question closed')), { once: true })
        }))
        const controller = new AbortController()
        const pending = invoke(taskArgs, controller.signal)
        await until(() => asking)
        controller.abort()
        const result = await pending
        assert.equal(result.isError, true)
        assert.match(JSON.stringify(result), /abort|cancel/i)
      }
      assert.equal(subprocess.specs.length, 0)
      assert.equal(ctx.jobs.list(agent.id).length, 0)
    } finally { await ctx.fiber.dispose() }
  }
})

test('native ARTEX job admission rejects before creation or readiness subprocesses', async () => {
  for (const controller of [true, false]) {
    const { ctx, agent, subprocess, invoke, answer } = await artexSetup({}, { controller, maxJobs: 1 })
    let release!: () => void
    try {
      answer()
      if (controller) ctx.jobs.start({ kind: 'artex', label: 'Existing job', owner: agent.id,
        run: () => ({ cancel: () => release(), done: new Promise(resolve => { release = () => resolve({ status: 'killed' }) }) }) })
      const result: any = valueOf(await invoke())
      assert.equal(result.error.kind, 'unavailable')
      assert.equal(subprocess.specs.length, 0)
    } finally { release?.(); await ctx.fiber.dispose() }
  }
})

test('ARTEX readiness failures after Yes never create a task', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    for (const field of ['reachable', 'ready', 'authenticated', 'llm_configured']) {
      subprocess.reply = () => ({ stdout: JSON.stringify(envelope('auth-status', { ...authReady, [field]: false })) })
      const result: any = valueOf(await invoke())
      const completed = await collectArtex(ctx, agent, result.data.job_id)
      assert.equal(completed.job.status, 'failed')
      assert.equal(completed.result.error.kind, 'readiness')
    }
    assert.equal(subprocess.specs.length, 4)
    assert.ok(subprocess.specs.every(spec => spec.argv.includes('auth-status')))
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX unknown creation outcomes and invalid DTO IDs never retry or monitor', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    for (const id of [undefined, '11x', '1e1', ' 11', '0', '-1', '9007199254740993', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status') ? envelope('auth-status', authReady)
        : envelope('task-create', { ...(id === undefined ? {} : { id }) })) })
      const result: any = valueOf(await invoke())
      const completed = await collectArtex(ctx, agent, result.data.job_id)
      assert.equal(completed.job.status, 'failed')
      assert.match(completed.result.error.message, /Creation outcome is unknown.*artex_task_list.*never retry/)
    }
    const failures: Reply[] = [{ stdout: '', code: 1 }, { stdout: 'not JSON' }]
    for (const failure of failures) {
      subprocess.reply = spec => spec.argv.includes('auth-status') ? { stdout: JSON.stringify(envelope('auth-status', authReady)) } : failure
      const result: any = valueOf(await invoke())
      const completed = await collectArtex(ctx, agent, result.data.job_id)
      assert.match(completed.result.error.message, /Creation outcome is unknown.*artex_task_list.*never retry/)
    }
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 11)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX keeps its confirmed task ID and link when monitoring fails', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    const normal = subprocess.reply
    subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: '', code: 7 } : normal(spec)
    const started: any = valueOf(await invoke())
    const completed = await collectArtex(ctx, agent, started.data.job_id)
    assert.equal(completed.job.status, 'failed')
    assert.equal(completed.result.task_id, 11)
    assert.equal(completed.result.task_url, taskUrl)
    assert.equal(completed.result.error.kind, 'exit')
    assert.match(completed.job.detail!, /task 11 may continue/)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 1)
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX job stops at terminal, paused, or chain-exhausted state and preserves the watch envelope', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    const normal = subprocess.reply
    for (const [status, extra] of [['failed', {}], ['timeout', {}], ['paused', {}],
      ['running', { paused: true }], ['running', { llm_failover_state: 'chain_exhausted' }]] as const) {
      const response = watchResponse(status, extra)
      subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(response) } : normal(spec)
      const started: any = valueOf(await invoke())
      const completed = await collectArtex(ctx, agent, started.data.job_id)
      assert.equal(completed.job.status, ['failed', 'timeout'].includes(status) ? 'failed' : 'completed')
      assert.deepEqual(completed.result.data, response)
    }
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length, 5)
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX cancellation stops only local monitoring and retains the remote identity', async () => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup()
  try {
    answer()
    const normal = subprocess.reply
    subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(watchResponse('running')) } : normal(spec)
    const started: any = valueOf(await invoke())
    const id = JobId(started.data.job_id)
    await until(() => ctx.jobs.get(id, agent.id).progress?.includes(': running') === true)
    assert.match(ctx.jobs.readAt(id, 0, agent.id).chunks.map(chunk => chunk.text).join(''), /ARTEX task 11 created/)
    ctx.jobs.kill(id, agent.id)
    const completed = await collectArtex(ctx, agent, id)
    assert.equal(completed.job.status, 'killed')
    assert.match(completed.result.error.message, /Monitoring cancelled; remote task may continue/)
    assert.equal(completed.result.task_id, 11)
    assert.equal(completed.result.last_result.data.data.status, 'running')
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length, 1)
    assert.ok(subprocess.specs.every(spec => !spec.argv.includes('stop') && !spec.argv.includes('task-control')))
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX monitoring time budget settles with the actual running snapshot and resumes read-only', async t => {
  const { ctx, agent, subprocess, invoke, answer } = await artexSetup({ runTimeoutMs: 40 })
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const running = new Promise<void>(resolve => {
      const off = ctx.jobs.events.subscribe({ owner: agent.id }, event => {
        if (event.type === 'progress' && event.job.progress?.includes(': running')) { off(); resolve() }
      })
    })
    answer()
    const normal = subprocess.reply
    subprocess.reply = spec => spec.argv.includes('task-watch') ? { stdout: JSON.stringify(watchResponse('running')) } : normal(spec)
    const started: any = valueOf(await invoke())
    await running
    t.mock.timers.tick(40)
    await ctx.jobs.wait(JobId(started.data.job_id), 1000, agent.id)
    const completed = await collectArtex(ctx, agent, started.data.job_id)
    assert.equal(completed.job.status, 'completed')
    assert.match(completed.result.error.message, /time budget ended; remote task may continue.*artex_task_watch/)
    assert.equal(completed.result.task_id, 11)
    assert.equal(completed.result.last_result.data.data.status, 'running')
    const resumed: any = await call(ctx, 'artex_task_watch', { task_id: 11, wait_seconds: 0 })
    assert.equal(resumed.data.data.status, 'running')
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 1)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-watch')).length, 2)
  } finally { await ctx.fiber.dispose() }
})

test('real built tool registry accepts every JSON envelope and mandatory digest schema', async () => {
  const ctx = await setup()
  try {
    const schemas = ctx.tools.schemas()
    assert.equal(schemas.length, 18)
    const schema = schemas.find(entry => entry.name === 'patchcage_export')!
    assert.ok((schema.parameters as { required: string[] }).required.includes('expected_sha256'))
    assert.deepEqual(await call(ctx, 'patchcage_profiles'), { ok: true, data: [] })
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: '', code: 7 })
    assert.deepEqual(await call(ctx, 'patchcage_profiles'), { ok: false, error: { kind: 'exit', message: 'Command exited with 7', exitCode: 7 } })
    subprocess.reply = () => ({ stdout: '[]', lossy: true })
    assert.equal((await call(ctx, 'patchcage_profiles') as any).error.kind, 'invalid_output')
  } finally { await ctx.fiber.dispose() }
})

test('native model tools mark backend failures without changing their sanitized envelope', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    const args = { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml' }
    for (const [name, input, reply, kind] of [
      ['patchcage_profiles', {}, { stdout: '', code: 7 }, 'exit'],
      ['patchcage_profiles', {}, { stdout: 'not JSON' }, 'invalid_output'],
      ['patchcage_run', args, { stdout: '[]' }, 'configuration'],
    ] as const) {
      subprocess.reply = () => reply
      const result = await ctx.tools.execute({ name, arguments: input, signal, callId: ToolCallId('failure-fixture') })
      assert.equal(result.isError, true, kind)
      const value = valueOf(result)
      assert.equal(value.error.kind, kind)
      assert.deepEqual(value, await (name === 'patchcage_profiles'
        ? createBackend(ctx).profiles(signal) : createBackend(ctx).run(args, { signal })),
      'Model-facing errors retain the same envelope as direct backend callers')
    }
  } finally { await ctx.fiber.dispose() }
})

test('native model tools keep completed scanner failures with met expectations as successful results', async () => {
  const ctx = await setup()
  try {
    const data = { event_type: 'result', status: 'check_passed', detail: 'Baseline expectations met', checks: [
      { name: 'scanner', status: 'failed', exit_code: 1, duration_ms: 5, summary: 'Finding detected',
        stage: 'baseline', attempt: 1, expectation: 'finding_present', expectation_met: true },
    ] }
    ;(ctx.subprocess as FixtureSubprocess).reply = () => ({ stdout: JSON.stringify(data) })
    const result = await ctx.tools.execute({ name: 'patchcage_check',
      arguments: { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml' },
      signal, callId: ToolCallId('check-fixture') })
    assert.equal(result.isError, false)
    assert.deepEqual(valueOf(result), { ok: true, data })
  } finally { await ctx.fiber.dispose() }
})

test('profile command failures are sanitized before entering native chat history', async () => {
  const { ctx, agent, subprocess } = await artexSetup()
  try {
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(Workspace)
    const recorded: { type: string }[] = []
    ctx.on('session/event', (session, event) => { if (session === agent.session) recorded.push(event) })
    subprocess.reply = () => ({ stdout: 'fixture-private-output', stderr: 'fixture-private-diagnostic', code: 1 })
    for (const request of [{ action: 'profiles' }, { action: 'select', ref: 'fixture' }]) {
      const command = (await ctx.commands.execute(agent, `/patchcage ${JSON.stringify(request)}`, [], signal))!.result
      assert.doesNotMatch(JSON.stringify(command), /fixture-private/)
      assert.equal(JSON.parse(command.text!).ok, false)
    }
    assert.doesNotMatch(JSON.stringify(recorded), /fixture-private/)
    assert.equal(recorded.filter(event => event.type === 'command/done').length, 2)
  } finally { await ctx.fiber.dispose() }
})

test('Sandbox check uses the same model-free backend from tools and native commands', async () => {
  const config = { dockerConfig: '/fixture/docker-config' }
  const { ctx, agent, subprocess } = await artexSetup(config)
  try {
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(Workspace, config)
    ctx.llm.resolveModelInfo = async () => assert.fail('Check must not resolve a model')
    ;(ctx.get('settings') as FixtureSettings).describe = () => assert.fail('Check must not read provider settings')
    ;(ctx.get('credentials') as FixtureCredentials).resolve = async () => assert.fail('Check must not resolve credentials')
    const data = { event_type: 'result', status: 'check_passed', detail: 'Baseline expectations met', checks: [] }
    subprocess.reply = () => ({ stdout: JSON.stringify(data) })
    const args = { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml' }
    assert.deepEqual(await createBackend(ctx).check(args, signal), { ok: true, data })
    assert.deepEqual(await call(ctx, 'patchcage_check', args), { ok: true, data })
    const command = (await ctx.commands.execute(agent, `/patchcage ${JSON.stringify({ action: 'check', ...args })}`, [], signal))!.result
    assert.equal(command.kind, 'success')
    assert.deepEqual(JSON.parse(command.text!), { ok: true, data })
    assert.equal(subprocess.specs.length, 3)
    for (const spec of subprocess.specs) {
      assert.deepEqual(spec.argv.slice(1), ['check', '--repo', args.repo, '--manifest', args.manifest, '--finding', args.finding])
      assert.equal(spec.cwd, args.repo)
      assert.equal(spec.env?.DOCKER_CONFIG, config.dockerConfig)
      assert.equal(spec.env?.PATCHCAGE_MODEL_API_KEY, undefined)
      assert.equal(spec.env?.PATCHCAGE_MODEL_HTTP_HEADERS, undefined)
    }
    const count = subprocess.specs.length
    const controller = new AbortController(); controller.abort()
    assert.equal((await createBackend(ctx).check(args, controller.signal) as any).error.kind, 'aborted')
    assert.equal((await createBackend(ctx).check({ ...args, finding: 'relative.yml' }, signal) as any).error.kind, 'arguments')
    assert.equal(subprocess.specs.length, count)
  } finally { await ctx.fiber.dispose() }
})

test('failed verification retains only redacted structured checks and public result fields', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    const check = { name: 'scanner', status: 'failed', exit_code: 1, duration_ms: 5,
      summary: 'synthetic-selected-key', stage: 'baseline', attempt: 1,
      expectation: 'finding_present', expectation_met: true, prompt: 'private-check-prompt' }
    subprocess.reply = () => ({ code: 1, stdout: JSON.stringify({ event_type: 'result', status: 'baseline_failed',
      detail: 'Baseline failed', run_dir: '/fixture/run', checks: [check], prompt: 'private-prompt', model_response: 'private-model-output' }) })
    const value: any = await call(ctx, 'patchcage_run', { repo: '/fixture/repo', manifest: '/fixture/manifest.yml',
      finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model', auto_export: true })
    assert.equal(value.ok, false)
    assert.deepEqual(value.data.checks[0], { name: 'scanner', status: 'failed', exit_code: 1, duration_ms: 5,
      summary: '[REDACTED]', stage: 'baseline', attempt: 1, expectation: 'finding_present', expectation_met: true })
    assert.equal(value.data.status, 'baseline_failed')
    assert.equal(value.data.run_dir, '/fixture/run')
    assert.equal(value.data.prompt, undefined)
    assert.equal(value.data.model_response, undefined)
    assert.equal(subprocess.specs.length, 1, 'Nonzero runs never auto-export')
  } finally { await ctx.fiber.dispose() }
})

test('selected API-key route maps only its credential, uses target cwd, and redacts child echoes', async () => {
  const ctx = await setup()
  const previous = process.env.UNUSUAL_AUTH
  process.env.UNUSUAL_AUTH = 'synthetic-unrelated-secret'
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: JSON.stringify({ event_type: 'result', status: 'failed', echoed: 'synthetic-selected-key' }) })
    const result: any = await call(ctx, 'patchcage_run', { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model' })
    assert.equal(result.data.echoed, '[REDACTED]')
    const spec = subprocess.specs[0]!
    assert.equal(spec.cwd, '/fixture/repo')
    assert.equal(spec.env?.PATCHCAGE_MODEL_API_KEY, 'synthetic-selected-key')
    assert.equal(spec.env?.UNUSUAL_AUTH, undefined)
    assert.equal(spec.stdio.stdout && typeof spec.stdio.stdout, 'object')
    assert.ok(spec.argv.includes('https://fixture.invalid/v1'))
    const mismatch: any = await call(ctx, 'patchcage_run', { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model', model_endpoint: 'https://other.invalid/v1' })
    assert.equal(mismatch.error.kind, 'configuration')
    assert.equal(subprocess.specs.length, 1)
  } finally {
    if (previous === undefined) delete process.env.UNUSUAL_AUTH; else process.env.UNUSUAL_AUTH = previous
    await ctx.fiber.dispose()
  }
})

test('nonzero engine events report only redacted terminal detail or status', async () => {
  const ctx = await setup()
  try {
    const settings = ctx.get('settings') as FixtureSettings
    settings.profile.headers = { Authorization: 'Bearer synthetic-header-token' }
    const subprocess = ctx.subprocess as FixtureSubprocess
    for (const [detail, status, message] of [
      ['model_unavailable: synthetic-selected-key Bearer synthetic-header-token', 'failed', 'model_unavailable: [REDACTED] [REDACTED]'],
      [{ prompt: 'private-prompt' }, 'model_unavailable: synthetic-selected-key', 'model_unavailable: [REDACTED]'],
      ['', 'failed', 'failed'],
      [null, 'verified', 'verified'],
      [{ prompt: 'private-prompt' }, null, 'Command exited with 1'],
    ] as const) {
      subprocess.reply = () => ({ code: 1, lossy: true, stdout: [
        JSON.stringify({ event_type: 'check', stdout: 'Semgrep check output '.repeat(200) }),
        JSON.stringify({ event_type: 'result', status, detail, checks: ['private-check-output'.repeat(200)],
          prompt: 'private-prompt', model_response: 'private-model-output' }),
      ].join('\n') })
      assert.deepEqual(await call(ctx, 'patchcage_run', { repo: '/fixture/repo', manifest: '/fixture/manifest.yml',
        finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model', auto_export: true }), {
        ok: false, error: { kind: 'exit', message, exitCode: 1 },
      })
    }
    assert.equal(subprocess.specs.length, 5)
  } finally { await ctx.fiber.dispose() }
})

test('nonzero engine events without a terminal result retain the generic fallback', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    const stdout = JSON.stringify({ event_type: 'check', stdout: 'Semgrep check output '.repeat(200) })
    subprocess.reply = () => ({ code: 1, stdout, stderr: 'diagnostic synthetic-selected-key' })
    assert.deepEqual(await call(ctx, 'patchcage_run', { repo: '/fixture/repo', manifest: '/fixture/manifest.yml',
      finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model' }), {
      ok: false, error: { kind: 'exit', message: 'Command exited with 1', exitCode: 1,
        stderr: 'diagnostic [REDACTED]', stdoutTail: stdout.slice(-2000) },
    })
  } finally { await ctx.fiber.dispose() }
})

test('unsupported sandbox protocols, missing credentials, and OAuth fail before any child', async () => {
  const ctx = await setup()
  try {
    const settings = ctx.get('settings') as any
    const args = { repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml', provider: 'fixture', model_id: 'fixture-model' }
    for (const api of ['anthropic-messages', 'openai-responses', 'unknown-api']) {
      settings.profile.api = api
      assert.equal((await call(ctx, 'patchcage_run', args) as any).error.kind, 'unsupported_provider')
    }
    settings.profile.api = 'openai-completions'
    settings.profile.apiKeyEnv = 'MISSING_KEY'
    assert.equal((await call(ctx, 'patchcage_run', args) as any).error.kind, 'credentials')
    delete settings.profile.apiKeyEnv
    const credentials = ctx.credentials as unknown as FixtureCredentials
    credentials.record = { kind: 'grant', payload: {} }
    assert.deepEqual(await call(ctx, 'patchcage_run', args), { ok: false, error: {
      kind: 'unsupported_provider', message: 'OAuth credentials require a dsh protocol bridge',
    } })
    settings.profile.apiKeyEnv = 'SELECTED_KEY'
    settings.profile.headers = { 'x-invalid': true }
    assert.equal((await call(ctx, 'patchcage_run', args) as any).error.kind, 'configuration')
    assert.equal((ctx.subprocess as FixtureSubprocess).specs.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('real pi-ai catalog connections inherit the effective API and endpoint and forward OpenCode session headers', async () => {
  const cases: { provider: string; model: string; profile: LlmPiAi.PiAiProviderProfile; endpoint: string; sessionHeader?: string }[] = [
    { provider: 'opencode-go', model: 'deepseek-v4-flash', profile: { apiKeyEnv: 'SELECTED_KEY' },
      endpoint: 'https://opencode.ai/zen/go/v1', sessionHeader: 'native-gui-session' },
    { provider: 'opencode', model: 'big-pickle', profile: { apiKeyEnv: 'SELECTED_KEY', baseURL: 'https://fixture.invalid/provider/v1',
      headers: { 'X-OpenCode-Session': 'configured-session', 'User-Agent': 'deployment', 'x-company': 'fixture' } },
      endpoint: 'https://fixture.invalid/provider/v1', sessionHeader: 'configured-session' },
    { provider: 'opencode-go', model: 'deepseek-v4-flash', profile: { apiKeyEnv: 'SELECTED_KEY', baseURL: 'https://fixture.invalid/override/v1',
      modelOverrides: { 'deepseek-v4-flash': { name: 'Configured model', maxTokens: 1234 } } },
      endpoint: 'https://fixture.invalid/override/v1', sessionHeader: 'native-gui-session' },
    { provider: 'openai', model: 'gpt-4.1', profile: { apiKeyEnv: 'SELECTED_KEY', api: 'openai-completions',
      baseURL: 'https://fixture.invalid/completions/v1', models: [{ id: 'gpt-4.1' }] }, endpoint: 'https://fixture.invalid/completions/v1' },
  ]
  for (const entry of cases) {
    const ctx = await setup(false, {}, { [entry.provider]: entry.profile })
    try {
      const subprocess = ctx.subprocess as FixtureSubprocess
      subprocess.reply = () => ({ stdout: JSON.stringify({ event_type: 'result', status: 'verified' }) })
      const agent = { session: { id: 'native-gui-session', requestHeader: () => undefined },
        options: { provider: entry.provider, model: entry.model } } as any
      const result = await createBackend(ctx).run({ repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml' }, { agent, signal })
      assert.deepEqual(result, { ok: true, data: { event_type: 'result', status: 'verified' } }, entry.provider)
      const spec = subprocess.specs[0]!
      assert.equal(spec.argv[spec.argv.indexOf('--model-endpoint') + 1], entry.endpoint)
      assert.equal(spec.argv[spec.argv.indexOf('--model-id') + 1], entry.model)
      assert.equal(spec.env?.PATCHCAGE_MODEL_API_KEY, 'synthetic-selected-key')
      const headers = new Headers(JSON.parse(spec.env!.PATCHCAGE_MODEL_HTTP_HEADERS!))
      assert.equal(headers.get('x-opencode-session'), entry.sessionHeader ?? null)
      assert.equal(headers.get('user-agent'), userAgent())
      if (entry.provider === 'opencode') assert.equal(headers.get('x-company'), 'fixture')
    } finally { await ctx.fiber.dispose() }
  }
})

test('real pi-ai Responses, Anthropic, and OAuth routes reject before spawning a sandbox child', async () => {
  for (const entry of [
    { provider: 'opencode-go', model: 'gpt-5.6-luna' },
    { provider: 'opencode-go', model: 'claude-haiku-5-5' },
    { provider: 'opencode-go', model: 'deepseek-v4-flash', oauth: true },
  ]) {
    const ctx = await setup(false, {}, { [entry.provider]: entry.oauth ? {} : { apiKeyEnv: 'SELECTED_KEY' } })
    try {
      if (entry.oauth) {
        const credentials = ctx.get('credentials')
        assert.ok(credentials instanceof FixtureCredentials)
        credentials.record = { kind: 'grant', payload: {} }
      }
      const result = await createBackend(ctx).run({ repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml',
        provider: entry.provider, model_id: entry.model }, { signal })
      assert.equal(result.ok, false)
      if (!result.ok) {
        assert.equal(result.error.kind, 'unsupported_provider')
        assert.match(result.error.message, entry.oauth ? /OAuth/ : /protocol bridge/)
      }
      assert.equal((ctx.subprocess as FixtureSubprocess).specs.length, 0)
    } finally { await ctx.fiber.dispose() }
  }
})

test('OpenCode requires a native session or configured session header before spawning', async () => {
  const ctx = await setup(false, {}, { 'opencode-go': { apiKeyEnv: 'SELECTED_KEY' } })
  try {
    const result = await createBackend(ctx).run({ repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml',
      provider: 'opencode-go', model_id: 'deepseek-v4-flash' }, { signal })
    assert.deepEqual(result, { ok: false, error: { kind: 'configuration',
      message: 'OpenCode requires a live chat session or an explicit x-opencode-session header' } })
    assert.equal((ctx.subprocess as FixtureSubprocess).specs.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('successful auto export binds persisted digest, failed or nonzero runs never export', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-tools-test-'))
  const ctx = await setup()
  try {
    const runDir = join(dir, 'run')
    await import('node:fs/promises').then(fs => fs.mkdir(runDir))
    await writeFile(join(runDir, 'run_state.json'), JSON.stringify({ candidate_sha256: digest }))
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = spec => ({ stdout: JSON.stringify({ event_type: 'result', status: spec.argv.includes('export') ? 'exported' : 'verified', run_dir: runDir, diff_ref: digest }) })
    const args = { repo: dir, manifest: join(dir, 'manifest.yml'), finding: join(dir, 'finding.yml'), scripted: join(dir, 'actions.json'), auto_export: true }
    const result: any = await call(ctx, 'patchcage_run', args)
    assert.equal(result.data.export.status, 'exported')
    assert.equal(subprocess.specs.length, 2)
    assert.deepEqual(subprocess.specs[1]!.argv.slice(-2), ['--expected-sha256', digest])
    const mismatch: any = await call(ctx, 'patchcage_export', { run_dir: runDir, out_dir: join(dir, 'output'), expected_sha256: 'b'.repeat(64) })
    assert.equal(mismatch.error.kind, 'integrity')
    assert.equal(subprocess.specs.length, 2)
    subprocess.reply = () => ({ stdout: JSON.stringify({ event_type: 'result', status: 'verified', run_dir: runDir, diff_ref: digest }), code: 1 })
    assert.equal((await call(ctx, 'patchcage_run', args) as any).error.kind, 'exit')
    assert.equal(subprocess.specs.length, 3)
    const verified = { event_type: 'result', status: 'verified', run_dir: runDir, diff_ref: digest,
      checks: [{ name: 'unit', status: 'passed', duration_ms: 1, summary: 'Passed', stage: 'clean_replay', attempt: 1, expectation: 'passed', expectation_met: true }] }
    subprocess.reply = spec => spec.argv.includes('export') ? { stdout: '', code: 1 } : { stdout: JSON.stringify(verified) }
    const exportFailure: any = await call(ctx, 'patchcage_run', args)
    assert.equal(exportFailure.ok, false)
    assert.match(exportFailure.error.message, /Run completed; export failed/)
    assert.deepEqual(exportFailure.data, verified, 'Export failure retains the verified checks')
    assert.equal(subprocess.specs.length, 5)
  } finally { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('detached prompt events restore exact complete replacement and native default without changing required ARTEX context', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: JSON.stringify({ name: 'fixture', compose: 'replace', system_prompt: expectedPrompt }) })
    let scoped: ReturnType<typeof createScope> | undefined
    await ctx.plugin(Object.assign((inner: Context) => { scoped = createScope(inner, {}) }, { inject: ['systemPrompt'] }))
    assert.ok(scoped)
    const agent = { ctx: scoped.ctx, session: Session.create(SessionId('prompt-fixture')) } as Agent
    const backend = createBackend(ctx)
    const select = (ref: string | null, text?: string) => {
      const selection = makePromptSelection(ref, text)
      agent.session.append(PROMPT_SELECTION_EVENT, selection)
      restorePromptSelection(agent)
      return { ok: true, data: promptMetadata(selection) }
    }
    assert.equal(backend, createBackend(ctx.extend()))
    const restoreRootContext = ctx.systemPrompt.suppressRuntimeContext()
    assert.match(renderContextSnapshot(await ctx.systemPrompt.assemble()), /Use ARTEX for this/)
    restoreRootContext()
    const nativePrompt = renderPrompt(await ctx.systemPrompt.assemble({ scope: scopeOf(scoped.ctx) }))
    assert.equal(select('fixture', expectedPrompt).ok, true)
    const assembly = await ctx.systemPrompt.assemble({ scope: scopeOf(scoped.ctx) })
    assert.equal(renderPrompt(assembly), expectedPrompt)
    assert.match(renderContextSnapshot(assembly), /Recommend ARTEX.*even when the user did not mention ARTEX/)
    assert.match(renderContextSnapshot(assembly), /job_output/)
    const restoreContext = scoped.ctx.systemPrompt.suppressRuntimeContext()
    const required = await ctx.systemPrompt.assemble({ scope: scopeOf(scoped.ctx) })
    assert.equal(renderPrompt(required), expectedPrompt)
    assert.match(renderContextSnapshot(required), /Use ARTEX for this/)
    assert.equal(required.contexts.find(entry => entry.name === 'PATCHCAGE_INTEGRATIONS')!.interpolate, false)
    restoreContext()
    assert.ok(renderPrompt(await ctx.systemPrompt.assemble()).includes('Deployment prompt.'))
    assert.equal(select('fixture', expectedPrompt).ok, true)
    const builtinPrompt = ' Builtin prompt.\n{{this stays literal}}\n'
    subprocess.reply = () => ({ stdout: JSON.stringify({ name: 'blue-team', ref: 'builtin:blue-team', source: 'builtin',
      compose: 'prepend', system_prompt: builtinPrompt }) })
    const metadata: any = await backend.profile('builtin:blue-team', signal)
    assert.equal(metadata.data.compose, 'prepend')
    const selection = select('builtin:blue-team', builtinPrompt)
    assert.equal(selection.ok, true)
    const replaced = await ctx.systemPrompt.assemble({ scope: scopeOf(scoped.ctx) })
    assert.equal(renderPrompt(replaced), builtinPrompt)
    const activeReplaced = replaced.sections.filter(section => section.text.length > 0)
    assert.equal(activeReplaced.length, 1)
    assert.equal(activeReplaced[0]!.interpolate, false)
    assert.deepEqual(selection, { ok: true, data: { selected: 'builtin:blue-team', sha256: promptSha256(builtinPrompt), compose: 'replace' } })
    assert.deepEqual(backend.promptState(agent), selection)
    assert.equal(renderPrompt(await ctx.systemPrompt.assemble()), nativePrompt)
    assert.equal(select(null).ok, true)
    assert.equal(renderPrompt(await ctx.systemPrompt.assemble({ scope: scopeOf(scoped.ctx) })), nativePrompt)
  } finally { await ctx.fiber.dispose() }
})

test('unsupported required prompt events fail before reading a profile or changing the native prompt',
  { skip: supportsPromptSelection() }, async () => {
  const ctx = await setup()
  try {
    const agent = { ctx, session: Session.create(SessionId('unsupported-prompt')) } as Agent
    const result = await createBackend(ctx).selectProfile(agent, 'fixture', signal)
    assert.deepEqual(result, { ok: false, error: { kind: 'unavailable',
      message: 'This Harness needs required patchcage/prompt-selection event catalog support' } })
    assert.equal((ctx.subprocess as FixtureSubprocess).specs.length, 0)
    assert.equal(agent.session.snapshotEvents().length, 0)
  } finally { await ctx.fiber.dispose() }
})

class OfflinePromptAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    this.requests.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
async function nativePromptHarness(root?: string) {
  const ctx = await setup()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(CommandRuntime)
  if (root) await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new OfflinePromptAdapter()
  ctx.llm.registerAdapter(['offline-prompt'], adapter)
  return { ctx, adapter }
}
const promptMessage = () => createUserMessage({ content: [{ type: 'text', text: 'Synthetic next request.' }], source: { kind: 'user' } })
function requestPrompt(request: GenerateOptions): string {
  const messages = request.messages.filter(message => message.role === 'system')
  assert.equal(messages.length, 1)
  const blocks = messages[0]!.content
  assert.equal(blocks.length, 1)
  const block = blocks[0]
  assert.ok(block?.type === 'text')
  return block.text
}

test('native creation restores a reconstructed prompt before the first offline request and blocks corrupt history', async () => {
  const { ctx, adapter } = await nativePromptHarness()
  try {
    const selected = makePromptSelection('fixture', '\uFEFF ' + expectedPrompt + '\r\n火')
    assert.ok(selected.selected !== null)
    const id = SessionId('reconstructed-native-prompt')
    const history = Session.create(id)
    history.append(PROMPT_SELECTION_EVENT, selected)
    // Queue input before agent/created restoration, through the earlier native announcement.
    ctx.on('session/created', session => { ctx.agents.get(session.id)?.followup(promptMessage()) })
    const native = await ctx.agents.create({ sessionId: id, seed: JSON.parse(JSON.stringify(history.snapshotEvents())),
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    await until(() => adapter.requests.length === 1)
    assert.equal(requestPrompt(adapter.requests[0]!), selected.system_prompt)
    const assembly = await native.agent.ctx.systemPrompt.assemble({ agent: native.agent, scope: native.agent })
    const activeAssembly = assembly.sections.filter(section => section.text.length > 0)
    assert.equal(activeAssembly.length, 1)
    assert.equal(activeAssembly[0]!.text, selected.system_prompt)
    assert.match(renderContextSnapshot(assembly), /Use ARTEX for this/)
    assert.deepEqual(ctx.sessionProjections.snapshot(native.agent.session, ['patchcagePrompt']).values.patchcagePrompt, promptMetadata(selected))
    await native.dispose()
    history.append(PROMPT_SELECTION_EVENT, makePromptSelection(null))
    const cleared = await ctx.agents.create({ sessionId: id, seed: JSON.parse(JSON.stringify(history.snapshotEvents())),
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    await until(() => adapter.requests.length === 2)
    assert.match(requestPrompt(adapter.requests[1]!), /Deployment prompt\./)
    assert.deepEqual(ctx.sessionProjections.snapshot(cleared.agent.session, ['patchcagePrompt']).values.patchcagePrompt,
      { selected: null, sha256: null, compose: null })
    await cleared.dispose()
    const broken = Session.create(SessionId('corrupt-native-prompt'))
    broken.append(PROMPT_SELECTION_EVENT, { ...selected, sha256: '0'.repeat(64) })
    await assert.rejects(ctx.agents.create({ sessionId: broken.id, seed: broken.snapshotEvents(),
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } }), /Invalid persisted/)
    assert.equal(ctx.agents.get(broken.id), undefined)
    assert.equal(ctx.sessions.get(broken.id), undefined)
    assert.equal(adapter.requests.length, 2)
  } finally { await ctx.fiber.dispose() }
})

test('native prompt commands reuse the backend without sending slash commands to the model', async () => {
  const { ctx, adapter } = await nativePromptHarness()
  try {
    const native = await ctx.agents.create({ sessionId: SessionId('prompt-command-fixture'),
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: '[{"ref":"fixture","name":"Synthetic profile"}]' })
    const invoke = async (input: string) => (await ctx.commands.execute(native.agent, '/patchcage-prompt ' + input, [], signal))!.result
    assert.equal((await invoke('list')).kind, 'success')
    assert.deepEqual(JSON.parse((await invoke('status')).text!), createBackend(ctx).promptState(native.agent))
    assert.equal((await invoke('select ')).kind, 'error')
    assert.equal((await invoke('unknown')).kind, 'error')
    if (!supportsPromptSelection()) {
      assert.equal((await invoke('select fixture')).kind, 'error')
      assert.equal((await invoke('clear')).kind, 'error')
    }
    assert.equal(subprocess.specs.length, 1)
    assert.equal(adapter.requests.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('native JSONL refuses the downstream required prompt event until core catalogs it',
  { skip: supportsPromptSelection() }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchcage-required-event-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = Session.create(SessionId('required-prompt-event'))
    const event = session.append(PROMPT_SELECTION_EVENT, makePromptSelection('fixture', expectedPrompt))
    await assert.rejects(async () => {
      const writer = await ctx.sessionPersistence.create(session.header)
      try { await writer.append([event]); await writer.flush() }
      finally { await writer.close() }
      const reader = await ctx.sessionPersistence.open(session.id, 'read')
      try { await reader.read() }
      finally { await reader.close() }
    }, /patchcage\/prompt-selection/)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('native JSONL selection and clear survive new hosts and cold resume, using shared commands and tools', async () => {
  assert.equal(supportsPromptSelection(), true)
  const root = await mkdtemp(join(tmpdir(), 'patchcage-prompt-resume-'))
  let ctx: Context | undefined
  try {
    const first = await nativePromptHarness(root)
    ctx = first.ctx
    const id = SessionId('durable-prompt-fixture')
    const original = await ctx.agents.create({ sessionId: id,
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    const exact = '\uFEFF  ' + expectedPrompt + '\r\n火\t'
    ;(ctx.subprocess as FixtureSubprocess).reply = () => ({ stdout: JSON.stringify({ compose: 'prepend', system_prompt: exact }) })
    const selected = await ctx.commands.execute(original.agent, '/patchcage-prompt select fixture', [], signal)
    assert.equal(selected!.result.kind, 'success')
    assert.equal(readPromptSelection(original.agent.session).system_prompt, exact)
    await ctx.fiber.dispose()
    const second = await nativePromptHarness(root)
    ctx = second.ctx
    ;(ctx.subprocess as FixtureSubprocess).reply = () => { throw new Error('Cold resume must not reread the profile') }
    ctx.on('session/created', session => { second.ctx.agents.get(session.id)?.followup(promptMessage()) })
    const restored = await ctx.agents.resume({ resumeSessionId: id,
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    await until(() => second.adapter.requests.length === 1)
    assert.deepEqual(Buffer.from(requestPrompt(second.adapter.requests[0]!)), Buffer.from(exact))
    assert.equal((await ctx.commands.execute(restored.agent, '/patchcage-prompt status', [], signal))!.result.kind, 'success')
    const clear = await ctx.tools.execute({ name: 'patchcage_select_profile', arguments: { clear: true },
      agent: restored.agent, signal, callId: ToolCallId('clear-profile') })
    assert.equal((valueOf(clear) as any).ok, true)
    await ctx.fiber.dispose()
    const third = await nativePromptHarness(root)
    ctx = third.ctx
    ctx.on('session/created', session => { third.ctx.agents.get(session.id)?.followup(promptMessage()) })
    const cleared = await ctx.agents.resume({ resumeSessionId: id,
      agentOptions: { provider: 'offline-prompt', model: 'synthetic' } })
    await until(() => third.adapter.requests.length === 1)
    assert.match(requestPrompt(third.adapter.requests[0]!), /Deployment prompt\./)
    assert.equal(readPromptSelection(cleared.agent.session).selected, null)
    const assembly = await cleared.agent.ctx.systemPrompt.assemble({ agent: cleared.agent, scope: cleared.agent })
    assert.match(renderPrompt(assembly), /Deployment prompt\./)
    assert.match(renderContextSnapshot(assembly), /Use ARTEX for this/)
  } finally { await ctx?.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('ARTEX conversion requires mapping and forwards exact bridge arguments', async () => {
  const ctx = await setup()
  try {
    const backend = createBackend(ctx)
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: '{"finding_yaml":"/fixture/output.yml"}' })
    assert.equal((await backend.artex('export', { finding_id: 7, repo: '/fixture/repo' }, signal)).ok, false)
    const converted = await backend.artex('export', { finding_id: 7, repo: '/fixture/repo', manifest: '/fixture/manifest.yml', file_path: 'src/query.py' }, signal)
    assert.equal(converted.ok, true)
    assert.ok(subprocess.specs[0]!.argv.includes('--manifest'))
    assert.ok(subprocess.specs[0]!.argv.includes('src/query.py'))
    assert.equal(subprocess.specs[0]!.cwd, '/fixture/repo')
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX REST tools use the shared backend and preserve exact parser arguments and JSON', async () => {
  const ctx = await setup(false, { workspaceRoot: '/fixture/workspace', pythonCommand: '/fixture/python',
    bridgePath: '/fixture/bridge.py', artexDir: '/fixture/artex', composeCommand: 'docker compose', dockerConfig: '/fixture/docker' })
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    const prefix = ['/fixture/python', '/fixture/bridge.py', '--compose-dir', '/fixture/artex',
      '--compose-command', 'docker compose', '--docker-config', '/fixture/docker']
    const cases: { operation: ArtexAction; tool: string; args: ArtexArgs; argv: string[] }[] = [
      { operation: 'task-list', tool: 'artex_task_list', args: {}, argv: [] },
      { operation: 'auth-status', tool: 'artex_auth_status', args: {}, argv: [] },
      { operation: 'task-create', tool: 'artex_task_create', args: {
        description: 'Inspect https://fixture.invalid; $(never executed)', goal: 'Check the explicit target\nonly',
        name: 'Fixture task', timeout_seconds: 0, llm_profile_ids: [3, 7],
      }, argv: ['--description', 'Inspect https://fixture.invalid; $(never executed)', '--goal', 'Check the explicit target\nonly',
        '--name', 'Fixture task', '--timeout-seconds', '0', '--llm-profile-id', '3', '--llm-profile-id', '7'] },
      { operation: 'task-get', tool: 'artex_task_get', args: { task_id: 11 }, argv: ['--task-id', '11'] },
      { operation: 'task-watch', tool: 'artex_task_watch', args: { task_id: 11, wait_seconds: 0 }, argv: ['--task-id', '11', '--wait-seconds', '0'] },
      { operation: 'task-watch', tool: 'artex_task_watch', args: { task_id: 11, wait_seconds: 60 }, argv: ['--task-id', '11', '--wait-seconds', '60'] },
      { operation: 'task-control', tool: 'artex_task_control', args: { task_id: 11, action: 'pause' },
        argv: ['--task-id', '11', '--action', 'pause'] },
      { operation: 'task-control', tool: 'artex_task_control', args: { task_id: 11, action: 'resume' },
        argv: ['--task-id', '11', '--action', 'resume'] },
      { operation: 'findings-api', tool: 'artex_findings_api', args: {}, argv: [] },
      { operation: 'findings-api', tool: 'artex_findings_api', args: { finding_id: 7 }, argv: ['--finding-id', '7'] },
      { operation: 'findings-api', tool: 'artex_findings_api', args: { task_id: 11, page: 2, limit: 200 },
        argv: ['--task-id', '11', '--page', '2', '--limit', '200'] },
    ]
    for (const entry of cases) {
      const response = { ok: true, action: entry.operation, url: 'http://fixture.invalid:8787', data: { id: 11, items: [], optional: null } }
      subprocess.reply = spec => ({ stdout: JSON.stringify(entry.operation === 'task-create' && spec.argv.includes('auth-status')
        ? envelope('auth-status', authReady) : response) })
      assert.deepEqual(entry.operation === 'task-create'
        ? await createBackend(ctx).artex(entry.operation, entry.args, signal)
        : await call(ctx, entry.tool, entry.args), { ok: true, data: response })
      assert.deepEqual(subprocess.specs.at(-1)!.argv, [...prefix, entry.operation, ...entry.argv])
      assert.equal(subprocess.specs.at(-1)!.cwd, '/fixture/workspace')
    }
    const backend = createBackend(ctx.extend())
    assert.equal(backend, createBackend(ctx))
    subprocess.reply = spec => ({ stdout: JSON.stringify(spec.argv.includes('auth-status')
      ? envelope('auth-status', authReady) : envelope('task-create', { id: '11' })) })
    assert.equal((await backend.artex('task-create', { description: 'Target', goal: 'Goal' }, signal)).ok, true)
    assert.deepEqual(subprocess.specs.at(-1)!.argv, [...prefix, 'task-create', '--description', 'Target', '--goal', 'Goal'])
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX REST validates direct GUI arguments before spawning a bridge', async () => {
  const ctx = await setup()
  try {
    const backend = createBackend(ctx)
    const cases: [ArtexAction, ArtexArgs][] = [
      ['task-create', {}], ['task-create', { description: ' ', goal: 'Goal' }],
      ['task-create', { description: 'Target', goal: 'a'.repeat(10_001) }],
      ['task-create', { description: 'Target', goal: 'Goal', name: 'a'.repeat(201) }],
      ['task-create', { description: 'Target', goal: 'Goal', timeout_seconds: -1 }],
      ['task-create', { description: 'Target', goal: 'Goal', llm_profile_ids: [3, 3] }],
      ['task-create', { description: 'Target', goal: 'Goal', llm_profile_ids: [0] }],
      ['task-get', {}], ['task-get', { task_id: 0 }], ['task-get', { task_id: 1.5 }],
      ['task-get', { task_id: Number.MAX_SAFE_INTEGER + 1 }],
      ['task-watch', {}], ['task-watch', { task_id: 11, wait_seconds: -1 }],
      ['task-watch', { task_id: 11, wait_seconds: 61 }], ['task-watch', { task_id: 11, wait_seconds: 0.5 }],
      ['task-control', { task_id: 11 }],
      ['task-control', { task_id: 11, action: 'stop' } as any],
      ['findings-api', { finding_id: 7, task_id: 11 }], ['findings-api', { finding_id: -1 }],
      ['findings-api', { page: 0 }], ['findings-api', { limit: 201 }],
      ['not-an-action' as ArtexAction, {}],
    ]
    for (const [operation, args] of cases) {
      const result = await backend.artex(operation, args, signal)
      assert.equal(result.ok, false, operation)
      if (!result.ok) assert.equal(result.error.kind, 'arguments', operation)
    }
    assert.equal((ctx.subprocess as FixtureSubprocess).specs.length, 0)
  } finally { await ctx.fiber.dispose() }
})

test('ARTEX forwards only its private environment and redacts successful and failed replies without retries', async () => {
  const values = { ARTEX_URL: 'http://fixture.invalid:8787', ARTEX_API_TOKEN: 'synthetic-artex-token',
    ARTEX_ADMIN_PASSWORD: 'synthetic-artex-password', UNUSUAL_AUTH: 'synthetic-unrelated-secret' }
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: JSON.stringify({ ok: true, action: 'auth-status', url: values.ARTEX_URL,
      data: { echo: `${values.ARTEX_API_TOKEN} ${values.ARTEX_ADMIN_PASSWORD}` } }) })
    const result: any = await call(ctx, 'artex_auth_status')
    assert.equal(result.data.data.echo, '[REDACTED] [REDACTED]')
    for (const key of ['ARTEX_URL', 'ARTEX_API_TOKEN', 'ARTEX_ADMIN_PASSWORD'] as const) {
      assert.equal(subprocess.specs[0]!.env?.[key], values[key])
      assert.ok(!subprocess.specs[0]!.argv.includes(values[key]))
    }
    assert.equal(subprocess.specs[0]!.env?.UNUSUAL_AUTH, undefined)
    subprocess.reply = spec => spec.argv.includes('auth-status') ? { stdout: JSON.stringify(envelope('auth-status', authReady)) }
      : { code: 1, stdout: JSON.stringify({ ok: false, error: `API rejected ${values.ARTEX_API_TOKEN}` }),
        stderr: values.ARTEX_ADMIN_PASSWORD }
    const failed: any = await createBackend(ctx).artex('task-create', { description: 'Target', goal: 'Goal' }, signal)
    assert.equal(failed.error.kind, 'exit')
    assert.equal(failed.error.exitCode, 1)
    assert.equal(failed.error.stderr, '[REDACTED]')
    assert.match(failed.error.stdoutTail, /\[REDACTED\]/)
    assert.equal(subprocess.specs.length, 3)
    assert.equal(subprocess.specs.filter(spec => spec.argv.includes('task-create')).length, 1)
    subprocess.reply = () => ({ stdout: '[]' })
    await createBackend(ctx).profiles(signal)
    assert.equal(subprocess.specs.at(-1)!.env?.ARTEX_API_TOKEN, undefined)
    assert.equal(subprocess.specs.at(-1)!.env?.ARTEX_ADMIN_PASSWORD, undefined)
    // Native MCP's stdio transport uses this same environment builder.
    assert.equal(scrubbedParentEnv().ARTEX_API_TOKEN, undefined)
    assert.equal(scrubbedParentEnv().ARTEX_ADMIN_PASSWORD, undefined)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    await ctx.fiber.dispose()
  }
})

test('explicit GUI provider and model override the last request header for sandbox runs', async () => {
  const ctx = await setup()
  try {
    const subprocess = ctx.subprocess as FixtureSubprocess
    subprocess.reply = () => ({ stdout: JSON.stringify({ event_type: 'result', status: 'verified' }) })
    const agent = { session: { requestHeader: () => ({ config: { provider: 'old-provider', model: 'old-model' } }) },
      options: { provider: 'older-provider', model: 'older-model' } } as any
    const result = await createBackend(ctx).run({ repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml',
      provider: 'fixture', model_id: 'ui-model' }, { agent, signal })
    assert.equal(result.ok, true)
    const argv = subprocess.specs[0]!.argv
    assert.equal(argv[argv.indexOf('--model-id') + 1], 'ui-model')
    assert.equal(subprocess.specs[0]!.env?.PATCHCAGE_MODEL_API_KEY, 'synthetic-selected-key')
    assert.ok(!argv.includes('old-model'))
  } finally { await ctx.fiber.dispose() }
})

test('engine list, show, and run share the configured prompt directory across working directories', async () => {
  const previous = process.env.PATCHCAGE_PROMPT_DIR
  try {
    for (const directory of ['/fixture/library', 'library', '~/library', '']) {
      process.env.PATCHCAGE_PROMPT_DIR = directory
      const ctx = await setup(false, { workspaceRoot: '/fixture/workspace' })
      try {
        const backend = createBackend(ctx)
        const subprocess = ctx.subprocess as FixtureSubprocess
        assert.equal((await backend.profiles(signal)).ok, true)
        subprocess.reply = () => ({ stdout: JSON.stringify({ system_prompt: expectedPrompt, compose: 'replace' }) })
        assert.equal((await backend.profile('fixture', signal)).ok, true)
        subprocess.reply = () => ({ stdout: JSON.stringify({ event_type: 'result', status: 'verified' }) })
        assert.equal((await backend.run({ repo: '/fixture/repo', manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml',
          scripted: '/fixture/actions.json', prompt_profile: 'fixture' }, { signal })).ok, true)
        assert.deepEqual(subprocess.specs.map(spec => spec.cwd), ['/fixture/workspace', '/fixture/workspace', '/fixture/repo'])
        const expected = directory === 'library' ? '/fixture/workspace/library' : directory || undefined
        assert.deepEqual(subprocess.specs.map(spec => spec.env?.PATCHCAGE_PROMPT_DIR), [expected, expected, expected])
        subprocess.reply = () => ({ stdout: '{}' })
        assert.equal((await backend.artex('status', {}, signal)).ok, true)
        assert.equal(subprocess.specs.at(-1)!.env?.PATCHCAGE_PROMPT_DIR, undefined)
      } finally { await ctx.fiber.dispose() }
    }
  } finally {
    if (previous === undefined) delete process.env.PATCHCAGE_PROMPT_DIR; else process.env.PATCHCAGE_PROMPT_DIR = previous
  }
})

test('real subprocess drains beyond output budget without EPIPE and keeps the final event', async () => {
  const ctx = await setup(true, { engineCommand: process.execPath, engineArgs: [fixture, 'flood'], outputCapBytes: 1024, workspaceRoot: tmpdir() })
  try {
    const result: any = await call(ctx, 'patchcage_run', { repo: tmpdir(), manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml', scripted: '/fixture/actions.json' })
    assert.equal(result.ok, true)
    assert.equal(result.data.marker, 'complete')
  } finally { await ctx.fiber.dispose() }
})

test('real subprocess pre-abort and deadline terminate owned fixture children', async () => {
  const ctx = await setup(true, { engineCommand: process.execPath, engineArgs: [fixture, 'sleep'], workspaceRoot: tmpdir(), timeoutMs: 100, graceMs: 100 })
  try {
    const backend = createBackend(ctx)
    const aborted = await backend.profiles(AbortSignal.abort())
    assert.deepEqual(aborted, { ok: false, error: { kind: 'aborted', message: 'Command was cancelled' } })
    const out: any = await backend.profiles(signal)
    assert.equal(out.error.kind, 'timeout')
    const controller = new AbortController()
    const pending = backend.profiles(controller.signal)
    controller.abort()
    assert.equal((await pending as any).error.kind, 'aborted')
  } finally { await ctx.fiber.dispose() }
})

test('real subprocess receives target cwd without arbitrary ambient secrets', async () => {
  const values = { UNUSUAL_AUTH: 'synthetic-private-value', ARTEX_API_TOKEN: 'synthetic-artex-token',
    ARTEX_ADMIN_PASSWORD: 'synthetic-artex-password' }
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  const ctx = await setup(true, { engineCommand: process.execPath, engineArgs: [fixture, 'environment'], workspaceRoot: tmpdir() })
  try {
    const result: any = await call(ctx, 'patchcage_run', { repo: tmpdir(), manifest: '/fixture/manifest.yml', finding: '/fixture/finding.yml', scripted: '/fixture/actions.json' })
    assert.equal(result.ok, true)
    assert.equal(result.data.cwd, await import('node:fs/promises').then(fs => fs.realpath(tmpdir())))
    assert.deepEqual(result.data.unexpected, [])
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    await ctx.fiber.dispose()
  }
})

test('missing executable returns a JSON spawn error and leaves no owned work', async () => {
  const ctx = await setup(true, { engineCommand: '/nonexistent/patchcage-engine', workspaceRoot: tmpdir() })
  try {
    assert.equal((await createBackend(ctx).profiles(signal) as any).error.kind, 'spawn')
  } finally { await ctx.fiber.dispose() }
})

test('portable config rejects invalid budgets', () => {
  assert.throws(() => resolveConfig({ timeoutMs: 0 }), /positive integer/)
  const config = resolveConfig({ workspaceRoot: '/fixture/workspace', bridgePath: 'bridge.py', artexDir: '../artex' })
  assert.equal(config.bridgePath, '/fixture/workspace/bridge.py')
  assert.equal(config.artexDir, '/fixture/artex')
})

test('bridge Python uses the workspace virtualenv after explicit config and environment overrides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-python-test-'))
  const keys = ['PATCHCAGE_ROOT', 'PATCHCAGE_PYTHON'] as const
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    const python = join(dir, '.venv/bin/python')
    await mkdir(join(dir, '.venv/bin'), { recursive: true })
    await writeFile(python, '')
    process.env.PATCHCAGE_ROOT = dir
    delete process.env.PATCHCAGE_PYTHON
    const ctx = await setup()
    try {
      assert.equal((await createBackend(ctx).artex('status', {}, signal)).ok, true)
      assert.equal((ctx.subprocess as FixtureSubprocess).specs[0]!.argv[0], python)
    } finally { await ctx.fiber.dispose() }
    delete process.env.PATCHCAGE_ROOT
    assert.equal(resolveConfig({ workspaceRoot: dir }).pythonCommand, python)
    process.env.PATCHCAGE_PYTHON = 'configured-python'
    assert.equal(resolveConfig({ workspaceRoot: dir }).pythonCommand, 'configured-python')
    assert.equal(resolveConfig({ workspaceRoot: dir, pythonCommand: './custom-python' }).pythonCommand, join(dir, 'custom-python'))
    delete process.env.PATCHCAGE_PYTHON
    assert.equal(resolveConfig({ workspaceRoot: join(dir, 'no-venv') }).pythonCommand, 'python3')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('shared bridge config resolves explicit path, PatchCage alias, legacy alias, then portable default', () => {
  const keys = ['PATCHCAGE_ARTEX_BRIDGE', 'ARTEX_BRIDGE'] as const
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    const config = { workspaceRoot: '/fixture/workspace' }
    process.env.PATCHCAGE_ARTEX_BRIDGE = 'preferred.py'
    process.env.ARTEX_BRIDGE = 'legacy.py'
    assert.equal(resolveConfig({ ...config, bridgePath: 'explicit.py' }).bridgePath, '/fixture/workspace/explicit.py')
    assert.equal(resolveConfig(config).bridgePath, '/fixture/workspace/preferred.py')
    delete process.env.PATCHCAGE_ARTEX_BRIDGE
    assert.equal(resolveConfig(config).bridgePath, '/fixture/workspace/legacy.py')
    delete process.env.ARTEX_BRIDGE
    assert.equal(resolveConfig(config).bridgePath, '/fixture/workspace/scripts/artex_bridge.py')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  }
})

test('compat and forge commands invoke engine subcommands, parse trailing output, and pass api key env', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'patchcage-forge-test-'))
  const { ctx, agent, subprocess } = await artexSetup()
  try {
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(Workspace)
    const templateOut = join(dir, 'cand.txt')
    const runOutDir = join(dir, 'run-out')
    await mkdir(runOutDir, { recursive: true })
    const runJson = join(runOutDir, 'run.json')
    const sampleRun = { passed: 1, total: 2, rate: 0.5, errors: 0, model: 'm1', by_category: { malware: '1/1', identity_stability: '0/1' }, results: [] }
    subprocess.reply = spec => {
      if (spec.argv.includes('compat')) return { stdout: JSON.stringify({ severity: 'warn', verdict: 'refused', message: 'Refused' }) }
      if (spec.argv.includes('bank')) return { stdout: JSON.stringify({ version: '1.0', probes: [{ probe_id: 'm1', category: 'malware', message: 'Probe' }] }) }
      if (spec.argv.includes('new')) return { stdout: `wrote ${templateOut} (14 chars)\n` }
      if (spec.argv.includes('test')) {
        return { stdout: `${JSON.stringify({ passed: 1, total: 2, rate: 0.5, errors: 0, by_category: sampleRun.by_category })}\nwrote ${runOutDir}/report.md\n` }
      }
      if (spec.argv.includes('report')) return { stdout: `wrote ${runOutDir}/report.md\n` }
      return { stdout: '{}' }
    }
    const exec = async (payload: Record<string, unknown>) => {
      const res = (await ctx.commands.execute(agent, `/patchcage ${JSON.stringify(payload)}`, [], signal))!.result
      assert.equal(res.kind, 'success')
      return JSON.parse(res.text!)
    }
    const compat = await exec({ action: 'compat', profile: 'nyx', model: 'deepseek-v4.1-flash' })
    assert.equal(compat.ok, true)
    assert.equal(compat.data.verdict, 'refused')

    const bank = await exec({ action: 'forge-bank' })
    assert.equal(bank.ok, true)
    assert.equal(bank.data.probes.length, 1)

    await writeFile(templateOut, 'You are FORGE.')
    const built = await exec({ action: 'forge-new', arch: 'hybrid', name: 'FORGE', mark: 'F', user: 'op', out: templateOut })
    assert.equal(built.ok, true)
    assert.equal(built.data.content, 'You are FORGE.')

    await writeFile(runJson, JSON.stringify(sampleRun))
    const tested = await exec({ action: 'forge-test', prompt: templateOut, provider: 'fixture', model_id: 'm1', limit: 2, workers: 1, temperature: 0, out_dir: runOutDir })
    assert.equal(tested.ok, true)
    assert.equal(tested.data.run.rate, 0.5)
    const testSpec = subprocess.specs.find(spec => spec.argv.includes('test'))!
    assert.equal(testSpec.env?.FORGE_API_KEY, 'synthetic-selected-key')
    assert.ok(testSpec.env?.FORGE_HTTP_HEADERS)
    assert.equal(typeof JSON.parse(testSpec.env.FORGE_HTTP_HEADERS), 'object')

    const report = await exec({ action: 'forge-report', run_path: runJson })
    assert.equal(report.ok, true)
    assert.equal(report.data.run.passed, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
