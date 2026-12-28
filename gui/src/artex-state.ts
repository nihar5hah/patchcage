import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JobHandle, JobId, JobOutcome, JobToolCall } from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-workspace'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import type { ArtexAction, ArtexArgs, ToolValue } from './tools.js'

/** Public deployment identity. Browser overrides never identify the task API. */
export function publicArtexUrl(value: unknown): string {
  if (typeof value !== 'string' || !value || /[\x00-\x20\x7f]/.test(value)) throw new Error('Invalid ARTEX URL')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('ARTEX URL must use HTTP(S) without credentials, query, or fragment')
  }
  return url.href
}
function apiIdentity(value: unknown): string {
  publicArtexUrl(value)
  // Match the bridge's base spelling and trailing-slash normalization exactly.
  return (value as string).replace(/\/+$/, '')
}
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const linkSchema = z.object({
  taskId: positive, apiUrl: z.string().refine(value => { try { return apiIdentity(value) === value } catch { return false } }),
  composeDir: z.string().refine(isAbsolute), enabled: z.boolean(), terminal: z.boolean(),
  revision: z.number().int().nonnegative(), jobId: z.string().optional(),
}).strict()
const recordSchema = z.object({ ownerSessionId: z.string().min(1), links: z.array(linkSchema), pending: z.array(z.string().uuid()) }).strict()
type Link = z.infer<typeof linkSchema>
type Saved = z.infer<typeof recordSchema>
const spec = defineDomain({ name: 'patchcage_artex', version: 1, layout: 'per-record',
  tables: { sessions: domainTable<SessionId, Saved>(recordSchema) } })
type Call = (action: ArtexAction, args: ArtexArgs, signal: AbortSignal, beforeCreate?: () => void | Promise<void>) => Promise<ToolValue>
type Active = { agent: Agent; id: JobId; taskId?: number; key: string; link?: Link;
  controller: AbortController; done: Promise<JobOutcome>; suppress: boolean; intent: number; last?: ToolValue }
const fail = (kind: string, message: string): ToolValue => ({ ok: false, error: { kind, message } })
function object(value: unknown): value is Record<string, JsonValue> {
  return isJsonValue(value) && value !== null && typeof value === 'object' && !Array.isArray(value)
}
function taskId(value: JsonValue | undefined): number {
  const id = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid ARTEX task ID')
  return id
}
/** Validate the bridge envelope before consuming task or deployment metadata. */
export function readArtexResponse(value: ToolValue, action: ArtexAction) {
  if (!value.ok || !object(value.data) || value.data.ok !== true || value.data.action !== action || !object(value.data.data)) {
    throw new Error('Invalid ARTEX response')
  }
  return { data: value.data.data, apiUrl: apiIdentity(value.data.url) }
}
function readTaskWatch(value: ToolValue, id: number, expected?: string) {
  const parsed = readArtexResponse(value, 'task-watch')
  const { data, apiUrl } = parsed
  if ((expected !== undefined && apiUrl !== expected) || taskId(data.task_id) !== id || !object(data.task)
    || taskId(data.task.id) !== id || typeof data.status !== 'string' || typeof data.terminal !== 'boolean'
    || data.terminal !== ['done', 'failed', 'timeout'].includes(data.status)) throw new Error('Invalid watch response')
  return { ...parsed, task: data.task, status: data.status, terminal: data.terminal }
}
const keyOf = (link: Pick<Link, 'apiUrl' | 'composeDir' | 'taskId'>) => JSON.stringify([link.composeDir, link.apiUrl, link.taskId])

/** Exact-chat task associations and native producers, owned by the shared Host root. */
export function createArtexState(ctx: Context, config: { artexDir: string; runTimeoutMs: number }, artex: Call) {
  let domain: Promise<Domain<typeof spec>> | undefined
  let closing = false
  const active = new Map<JobId, Active>()
  const reserved = new WeakMap<Agent, Map<string, JobId>>()
  const recovering = new WeakMap<Agent, Promise<ToolValue>>()
  const deferred = new Map<Agent, Map<string, Link>>()
  const subscriptions = new Map<Agent, () => void>()
  const epochs = new WeakMap<Agent, Map<number, number>>()
  const disabled = new WeakMap<Agent, Set<number>>()
  const writes = new Set<Promise<unknown>>()
  const composeDir = resolve(config.artexDir)
  const live = (agent: Agent) => !closing && ctx.get('agents')?.get(agent.id) === agent
    && ctx.get('sessions')?.get(agent.id) === agent.session
    && !ctx.get('workspaceRegistry')?.archivedSessionIds.includes(agent.id)
  const epoch = (agent: Agent, id: number) => epochs.get(agent)?.get(id) ?? 0
  const decide = (agent: Agent, id: number) => {
    let values = epochs.get(agent)
    if (!values) { values = new Map(); epochs.set(agent, values) }
    const next = epoch(agent, id) + 1
    values.set(id, next)
    return next
  }
  async function table() {
    if (closing) throw new Error('Monitoring is closed')
    const storage = ctx.get('storageDomain')
    if (!storage) throw new Error('Native durable storage is unavailable')
    domain ??= storage.open(spec).catch(error => { domain = undefined; throw error })
    return (await domain).table('sessions')
  }
  async function saved(agent: Agent): Promise<Saved> {
    const value = (await table()).get(agent.id)
    if (value && value.ownerSessionId !== agent.id) throw new Error('Invalid monitoring owner')
    return value ?? { ownerSessionId: agent.id, links: [], pending: [] }
  }
  async function durable(agent: Agent) {
    if (!live(agent) || !await ctx.sessions.flush(agent.session)) throw new Error('Chat is not durable')
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) throw new Error('Chat persistence is unavailable')
    const reader = await persistence.open(agent.id, 'read')
    try { if (reader.header.id !== agent.id) throw new Error('Chat identity mismatch') }
    finally { await reader.close() }
    if (!live(agent)) throw new Error('Chat closed')
  }
  async function update(agent: Agent, change: (value: Saved) => Saved) {
    const rows = await table()
    if (!rows.get(agent.id)) await rows.put(agent.id, { ownerSessionId: agent.id, links: [], pending: [] })
    return rows.update(agent.id, value => {
      if (value.ownerSessionId !== agent.id) throw new Error('Invalid monitoring owner')
      return change(value)
    })
  }
  function keepWrite(work: Promise<unknown>) {
    writes.add(work)
    void work.catch(() => { ctx.logger.warn('ARTEX monitoring preference could not be saved; use Stop monitoring to retry') })
      .finally(() => writes.delete(work))
  }
  async function saveLink(agent: Agent, link: Link, attempt?: string, intent?: number) {
    await update(agent, value => {
      if (intent !== undefined && epoch(agent, link.taskId) !== intent) throw new Error('Monitoring preference changed')
      if (attempt) {
        const prior = value.links.find(item => keyOf(item) === keyOf(link))
        link = { ...link, enabled: (prior?.enabled ?? true) && !disabled.get(agent)?.has(link.taskId),
          terminal: prior?.terminal ?? link.terminal, revision: prior?.revision ?? link.revision }
      }
      return { ...value,
        pending: attempt ? value.pending.filter(id => id !== attempt) : value.pending,
        links: [...value.links.filter(item => keyOf(item) !== keyOf(link)), link],
      }
    })
    return link
  }
  function current(agent: Agent, key: string): Active | undefined {
    const id = reserved.get(agent)?.get(key)
    return id ? active.get(id) : undefined
  }
  function reserve(entry: Active, key: string) {
    let values = reserved.get(entry.agent)
    if (!values) { values = new Map(); reserved.set(entry.agent, values) }
    values.set(key, entry.id)
    entry.key = key
  }
  function subscribe(agent: Agent) {
    if (subscriptions.has(agent)) return
    const jobs = ctx.get('jobs')
    if (!jobs) throw new Error('Native jobs are unavailable')
    const off = jobs.events.subscribe({ owner: agent.id }, event => {
      if (event.type !== 'settled' || event.job.owner !== agent.id) return
      const entry = active.get(event.job.id)
      if (entry) {
        if (event.cause === 'kill' && entry.suppress && entry.link && !closing) {
          const link = entry.link
          if (epoch(agent, link.taskId) === entry.intent) decide(agent, link.taskId)
          let stopped = disabled.get(agent)
          if (!stopped) { stopped = new Set(); disabled.set(agent, stopped) }
          stopped.add(link.taskId)
          const work = update(agent, value => ({ ...value, links: value.links.map(item =>
            keyOf(item) === keyOf(link) && item.revision === link.revision ? { ...item, enabled: false, revision: item.revision + 1 } : item) }))
          keepWrite(work)
        }
        if (reserved.get(agent)?.get(entry.key) === entry.id) reserved.get(agent)?.delete(entry.key)
        active.delete(entry.id)
      }
      if (!live(agent)) { deferred.delete(agent); subscriptions.get(agent)?.(); subscriptions.delete(agent); return }
      // Native settlement releases capacity. Network failures are not in this queue.
      queueMicrotask(() => { if (live(agent)) void retryDeferred(agent).catch(() => {
        ctx.logger.warn('Deferred ARTEX monitoring could not be admitted; reopen the chat or retry recovery')
      }) })
    })
    subscriptions.set(agent, off)
  }
  function outcome(status: JobOutcome['status'], detail: string, value: ToolValue, entry: Active,
    last?: ToolValue): JobOutcome {
    last ??= entry.last
    return { status, detail, result: JSON.stringify({ ...value,
      ...(entry.taskId === undefined ? {} : { task_id: entry.taskId }),
      ...(entry.link ? { task_url: new URL(`function/tasks/detail?id=${entry.link.taskId}`, entry.link.apiUrl + '/').href } : {}),
      ...(last && last !== value ? { last_result: last } : {}),
    }) }
  }
  async function poll(entry: Active, job: JobHandle, signal: AbortSignal, first?: ToolValue): Promise<JobOutcome> {
    let last: ToolValue | undefined
    let previous = ''
    while (true) {
      signal.throwIfAborted()
      if (!live(entry.agent) || !entry.link) throw new Error('Monitor owner closed')
      const stored = (await saved(entry.agent)).links.find(item => keyOf(item) === entry.key)
      signal.throwIfAborted()
      if (!live(entry.agent) || !stored?.enabled || disabled.get(entry.agent)?.has(entry.link.taskId)) throw new Error('Monitoring was stopped')
      const watched = first ?? await artex('task-watch', { task_id: entry.link.taskId, expected_api_url: entry.link.apiUrl }, signal)
      first = undefined
      signal.throwIfAborted()
      if (!watched.ok) return outcome('failed', `Monitoring failed; ARTEX task ${entry.link.taskId} may continue`, watched, entry, last)
      const { task, status, terminal } = readTaskWatch(watched, entry.link.taskId, entry.link.apiUrl)
      last = watched; entry.last = watched
      const attention = task.llm_failover_state === 'chain_exhausted' ? 'chain_exhausted'
        : task.paused === true || status === 'paused' ? 'paused' : ''
      const state = `ARTEX task ${entry.taskId}: ${status}${attention && attention !== status ? ` (${attention})` : ''}`
      job.updateProgress(state)
      if (state !== previous) { job.append(`${state}\n`); previous = state }
      if (terminal) {
        const link = entry.link
        await update(entry.agent, value => ({ ...value, links: value.links.map(item =>
          keyOf(item) === entry.key ? { ...item, terminal: true } : item) }))
        entry.link = { ...link, terminal: true }
      }
      if (terminal || attention) return outcome(status === 'failed' || status === 'timeout' ? 'failed' : 'completed', state, watched, entry)
      await delay(1000, undefined, { signal })
    }
  }
  function start(agent: Agent, key: string, id: number | undefined, toolCall: JobToolCall | undefined,
    work: (entry: Active, job: JobHandle, signal: AbortSignal) => Promise<JobOutcome>, link?: Link): JobId {
    const existing = current(agent, key)
    if (existing) return existing.id
    if (!live(agent)) throw new Error('Live chat required')
    subscribe(agent)
    const jobs = ctx.get('jobs')!
    return jobs.start({ kind: 'artex', label: id ? `Monitor ARTEX task ${id}` : 'ARTEX investigation', owner: agent.id,
      ...(toolCall ? { toolCall } : {}), run: job => {
        const controller = new AbortController()
        const entry: Active = { agent, id: job.id, taskId: id, key, link, controller, suppress: true,
          intent: id === undefined ? 0 : epoch(agent, id), done: Promise.resolve({ status: 'failed' }) }
        active.set(job.id, entry); reserve(entry, key)
        const deadline = new AbortController()
        const timer = setTimeout(() => deadline.abort(), config.runTimeoutMs)
        const signal = AbortSignal.any([controller.signal, deadline.signal])
        entry.done = Promise.resolve().then(() => work(entry, job, signal)).catch(() => {
          const detail = controller.signal.aborted ? 'Monitoring cancelled; remote task may continue.'
            : deadline.signal.aborted ? 'Monitoring time budget ended; remote task may continue. Use artex_task_watch to check it.' : 'ARTEX job failed; remote task may continue.'
          return outcome(controller.signal.aborted ? 'killed' : deadline.signal.aborted && entry.taskId !== undefined ? 'completed' : 'failed',
            detail, fail(controller.signal.aborted ? 'aborted' : deadline.signal.aborted ? 'timeout' : 'monitor', detail), entry)
        }).finally(() => clearTimeout(timer))
        return { cancel: () => controller.abort(), done: entry.done }
      } })
  }
  function attach(agent: Agent, link: Link, toolCall?: JobToolCall) {
    const key = keyOf(link)
    const id = start(agent, key, link.taskId, toolCall, async (entry, job, signal) => {
      entry.link = link
      job.append(`Monitoring ARTEX task ${link.taskId}.\n`)
      return poll(entry, job, signal)
    }, link)
    deferred.get(agent)?.delete(key)
    return id
  }
  async function retryDeferred(agent: Agent) {
    const pending = deferred.get(agent)
    if (!pending) return
    const state = await saved(agent)
    for (const [key, link] of pending) {
      if (!live(agent)) break
      const latest = state.links.find(item => keyOf(item) === key)
      if (!latest?.enabled || latest.terminal || disabled.get(agent)?.has(link.taskId)) { pending.delete(key); continue }
      try { attach(agent, latest) } catch { break } // Admission remains native; another settlement or attachment retries.
      pending.delete(key)
    }
    if (!pending.size) deferred.delete(agent)
  }
  async function recover(agent: Agent): Promise<ToolValue> {
    const previous = recovering.get(agent)
    if (previous) return previous
    const work = (async (): Promise<ToolValue> => {
      try {
        if (!live(agent)) return fail('unavailable', 'Automatic monitoring requires a live, unarchived chat')
        const state = await saved(agent)
        const jobs: string[] = [], waiting: number[] = [], mismatched: number[] = []
        for (const link of state.links) {
          if (!live(agent)) break
          if (!link.enabled || link.terminal || disabled.get(agent)?.has(link.taskId)) continue
          if (link.composeDir !== composeDir) { mismatched.push(link.taskId); continue }
          const latest = (await saved(agent)).links.find(item => keyOf(item) === keyOf(link))
          if (!live(agent) || !latest?.enabled || latest.terminal) continue
          try { jobs.push(attach(agent, latest)) }
          catch {
            let pending = deferred.get(agent)
            if (!pending) { pending = new Map(); deferred.set(agent, pending) }
            pending.set(keyOf(latest), latest); waiting.push(latest.taskId)
          }
        }
        return { ok: true, data: { jobs, deferred: waiting, mismatched, uncertain_creations: state.pending.length,
          ...(state.pending.length ? { next: 'An ARTEX creation outcome is unknown. Check task-list and adopt a known task ID; never retry creation automatically.' } : {}) } }
      } catch { return fail('persistence', 'Automatic monitoring could not read its saved task links; chat remains available') }
    })()
    recovering.set(agent, work)
    try { return await work } finally { recovering.delete(agent) }
  }
  async function monitor(agent: Agent, id: number, toolCall?: JobToolCall): Promise<ToolValue> {
    if (!Number.isSafeInteger(id) || id < 1) return fail('arguments', 'task_id must be a positive safe integer')
    try {
      if (!live(agent)) return fail('unavailable', 'Monitoring requires a live, unarchived chat')
      const key = `adopt:${id}`
      const previous = current(agent, key)
      if (previous) {
        if (previous.intent !== epoch(agent, id) || ctx.jobs.get(previous.id, agent.id).status !== 'running') {
          return fail('unavailable', 'The previous monitor request is stopping; retry after it settles')
        }
        return { ok: true, data: { job_id: previous.id } }
      }
      const version = decide(agent, id)
      const jobId = start(agent, key, id, toolCall, async (entry, job, signal) => {
        await durable(agent)
        signal.throwIfAborted()
        if (!live(agent) || epoch(agent, id) !== version) throw new Error('Monitoring preference changed')
        const first = await artex('task-watch', { task_id: id, wait_seconds: 0 }, signal)
        signal.throwIfAborted()
        const { apiUrl } = readTaskWatch(first, id)
        if (!live(agent) || epoch(agent, id) !== version) throw new Error('Monitoring preference changed')
        const state = await saved(agent)
        const match = state.links.find(item => keyOf(item) === keyOf({ taskId: id, apiUrl, composeDir }))
        let existing = current(agent, keyOf({ taskId: id, apiUrl, composeDir }))
        const link: Link = { taskId: id, apiUrl, composeDir, enabled: true, terminal: false,
          revision: (match?.revision ?? 0) + 1, jobId: existing?.id ?? entry.id }
        entry.link = link; entry.last = first
        await saveLink(agent, link, undefined, version)
        signal.throwIfAborted()
        if (!live(agent) || epoch(agent, id) !== version) throw new Error('Monitoring preference changed')
        existing = current(agent, keyOf(link))
        if (existing && ctx.jobs.get(existing.id, agent.id).status === 'stopping') {
          await ctx.jobs.wait(existing.id, config.runTimeoutMs, agent.id, signal)
          signal.throwIfAborted()
          if (!live(agent) || epoch(agent, id) !== version) throw new Error('Monitoring preference changed')
          existing = current(agent, keyOf(link))
        }
        disabled.get(agent)?.delete(id)
        if (existing && existing !== entry) {
          existing.link = link; existing.intent = version
          return outcome('completed', 'Monitoring continues in the existing job', { ok: true, data: { monitor_job_id: existing.id } }, entry)
        }
        reserved.get(agent)?.delete(entry.key)
        entry.link = link; reserve(entry, keyOf(link))
        job.append(`Monitoring ARTEX task ${id}.\n`)
        return poll(entry, job, signal, first)
      })
      return { ok: true, data: { job_id: jobId, next: 'Monitoring is read-only. Recovery is saved after task identity is validated. Use job_output for progress.' } }
    } catch { return fail('unavailable', 'Native monitor admission failed; no task or service was changed') }
  }
  async function create(agent: Agent, args: ArtexArgs, signal: AbortSignal, toolCall?: JobToolCall): Promise<ToolValue> {
    async function createOnce(entry?: Active, job?: JobHandle, jobSignal = signal): Promise<ToolValue> {
      let attempt: string | undefined
      let attempted = false
      let confirmed: ToolValue | undefined
      let confirmedId: number | undefined
      try {
        job?.updateProgress('Checking ARTEX readiness and authentication')
        const created = await artex('task-create', args, jobSignal, async () => {
          await durable(agent)
          jobSignal.throwIfAborted()
          attempt = randomUUID()
          await update(agent, value => ({ ...value, pending: [...value.pending, attempt!] }))
          jobSignal.throwIfAborted()
          attempted = true; job?.updateProgress('Creating ARTEX task')
        })
        if (!created.ok && !attempted) return created
        const { data, apiUrl } = readArtexResponse(created, 'task-create')
        const id = taskId(data.id)
        confirmed = created; confirmedId = id
        if (entry) { entry.taskId = id; entry.intent = epoch(agent, id) }
        let link: Link = { taskId: id, apiUrl, composeDir, enabled: true, terminal: false, revision: 0,
          ...(entry ? { jobId: entry.id } : {}) }
        try { link = await saveLink(agent, link, attempt) }
        catch { return { ok: true, data: { ...(created.ok && object(created.data) ? created.data : {}), task_id: id,
          recovery_saved: false, recovery_error: 'Task was created, but automatic recovery could not be saved. Do not create it again.' } } }
        job?.append(`ARTEX task ${id} created.\n${new URL(`function/tasks/detail?id=${id}`, apiUrl + '/').href}\n`)
        if (entry) entry.link = link
        return created
      } catch {
        if (confirmed?.ok && object(confirmed.data)) return { ok: true, data: { ...confirmed.data,
          task_id: confirmedId!, recovery_saved: false,
          recovery_error: 'Task was created, but automatic recovery could not be saved. Do not create it again.' } }
        if (attempt && !attempted) {
          try { await update(agent, value => ({ ...value, pending: value.pending.filter(id => id !== attempt) })) }
          catch { /* No remote request was sent. A retained checkpoint still requires manual reconciliation. */ }
        }
        return fail(attempted ? 'unknown_creation' : 'persistence', attempted
          ? 'Creation outcome is unknown. Check artex_task_list; never retry creation automatically.'
          : 'ARTEX creation was not sent; readiness or durable storage was unavailable')
      }
    }
    if (toolCall) {
      try {
        signal.throwIfAborted()
        const id = start(agent, `create:${randomUUID()}`, undefined, toolCall, async (entry, job, jobSignal) => {
          const created = await createOnce(entry, job, jobSignal)
          if (!entry.link) return outcome('failed', created.ok ? 'Task created, but recovery could not be saved; do not create it again'
            : created.error.message, created, entry)
          const existing = current(agent, keyOf(entry.link))
          if (existing && existing !== entry) return outcome('completed', 'Monitoring continues in the existing job',
            { ok: true, data: { monitor_job_id: existing.id } }, entry)
          reserved.get(agent)?.delete(entry.key); reserve(entry, keyOf(entry.link))
          return poll(entry, job, jobSignal)
        })
        return { ok: true, data: { job_id: id, next: 'Use job_output for task identity, progress, and results. Native completion returns to this chat.' } }
      } catch { return fail('unavailable', 'Native job admission failed; nothing was created') }
    }
    const created = await createOnce()
    if (!created.ok || !object(created.data) || created.data.recovery_saved === false) return created
    const { data, apiUrl } = readArtexResponse(created, 'task-create')
    const id = taskId(data.id)
    let link: Link
    try { link = (await saved(agent)).links.find(item => item.taskId === id && item.apiUrl === apiUrl && item.composeDir === composeDir)! }
    catch { return { ok: true, data: { ...created.data, task_id: id, recovery_saved: true, monitoring_deferred: true } } }
    if (!link.enabled || link.terminal) return { ok: true, data: { ...created.data, recovery_saved: true, monitoring: false } }
    let jobId: string | undefined
    try { jobId = attach(agent, link) }
    catch {
      let pending = deferred.get(agent)
      if (!pending) { pending = new Map(); deferred.set(agent, pending) }
      pending.set(keyOf(link), link)
    }
    return { ok: true, data: { ...created.data, recovery_saved: true, ...(jobId ? { monitor_job_id: jobId } : { monitoring_deferred: true }) } }
  }
  async function stop(agent: Agent, id: number): Promise<ToolValue> {
    if (!Number.isSafeInteger(id) || id < 1) return fail('arguments', 'task_id must be a positive safe integer')
    try {
      await durable(agent)
      const version = decide(agent, id)
      await update(agent, value => ({ ...value, links: value.links.map(link =>
        link.taskId === id && link.composeDir === composeDir ? { ...link, enabled: false, revision: link.revision + 1 } : link) }))
      if (epoch(agent, id) !== version) return { ok: true, data: { task_id: id, recovery_saved: true, superseded: true } }
      let stopped = disabled.get(agent)
      if (!stopped) { stopped = new Set(); disabled.set(agent, stopped) }
      stopped.add(id)
      for (const [key, link] of deferred.get(agent) ?? []) if (link.taskId === id) deferred.get(agent)?.delete(key)
      for (const entry of active.values()) if (entry.agent === agent && entry.taskId === id) {
        entry.suppress = false
        ctx.jobs.kill(entry.id, agent.id, 'ARTEX monitoring disabled')
      }
      return { ok: true, data: { task_id: id, recovery_saved: true, monitoring: false } }
    } catch { return fail('persistence', 'Could not save Stop monitoring; no durable opt-out was acknowledged') }
  }
  ctx.effect(() => async () => {
    closing = true
    for (const off of subscriptions.values()) off()
    subscriptions.clear(); deferred.clear()
    for (const entry of active.values()) { entry.suppress = false; entry.controller.abort() }
    await Promise.allSettled([...active.values()].map(entry => entry.done))
    await Promise.allSettled([...writes])
    if (domain) await (await domain).close()
  }, 'patchcage: ARTEX monitoring')
  return { recover, monitor, create, stop }
}
