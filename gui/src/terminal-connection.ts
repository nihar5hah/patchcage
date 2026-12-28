import { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import WebSocket from 'ws'
import { installConnection, type ConnectionHandle, type ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import * as gateway from '@deepseek-ai/dsh-api-gateway/client'
import * as registry from '@deepseek-ai/dsh-typert-registry/client'
import { RemoteStreamCarrierError, type ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import sessionRemote from '@deepseek-ai/dsh-api-session-controller/remote'
import commandsRemote from '@deepseek-ai/dsh-commands/remote'
import jobsRemote from '@deepseek-ai/dsh-api-job-controller/remote'
import workspacesRemote from '@deepseek-ai/dsh-api-workspace-controller/remote'
import questionsRemote from '@deepseek-ai/dsh-user-questions/remote'
import { createSessionControlStream, SessionEventStream, type SessionControlStream, type SessionJournalChange } from '@deepseek-ai/dsh-api-session-controller/client/transport'
import type { ModelSelection, SessionProjectionBaseline, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JobId } from '@deepseek-ai/dsh-jobs/brand'
import type { JobFollowFrame, JobListFrame } from '@deepseek-ai/dsh-api-job-controller/types'
import type { AskUserQuestionAnswer, AskUserQuestionRequestEvent, PendingUserQuestion } from '@deepseek-ai/dsh-user-questions/types'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remotes/client'

/** All URLs and credentials stay inside the connection instance. */
export interface TerminalConnectionOptions {
  url: string
  cwd: string
  sessionId?: string
  continueSession?: boolean
  fork?: boolean
  name?: string
  modelSelection?: ModelSelection
  signal?: AbortSignal
  onEvent?: (event: TerminalEvent) => void
  onQuestion?: (request: Omit<AskUserQuestionRequestEvent, 'agent'> & { agent?: Context }) => Promise<AskUserQuestionAnswer>
  onApproval?: (request: Omit<ApprovalRequestEvent, 'agent'> & { agent: Context }) => Promise<ApprovalOutcome>
}

export type TerminalEvent =
  | { type: 'state'; state: string }
  | { type: 'journal'; sessionId: string; change: SessionJournalChange }
  | { type: 'projections'; sessionId: string; projections: SessionProjectionBaseline }
  | { type: 'jobs'; frame: JobListFrame }
  | { type: 'job'; jobId: string; frame: JobFollowFrame }
  | { type: 'questions'; questions: readonly PendingUserQuestion[] }
  | { type: 'error'; error: TerminalError }

/** Deliberately excludes Host error text, nested causes, URLs, and cookies. */
export class TerminalError extends Error {
  readonly code: 'connection' | 'request' | 'uncertain' | 'input' | 'closed' | 'archived' | 'recovery' | 'recovery-uncertain'
  constructor(code: TerminalError['code']) {
    super({
      connection: 'Could not connect to the Harness host.',
      request: 'The host could not complete this request.',
      uncertain: 'Request outcome unknown. Check the restored session before resubmitting.',
      input: 'Invalid terminal options or input.',
      closed: 'The terminal connection is closed.',
      archived: 'This session is archived. Restore it in the browser before resuming.',
      recovery: 'Could not recover ARTEX monitoring. Chat is still available.',
      'recovery-uncertain': 'An ARTEX creation outcome is unknown. Check the task list and adopt a known task ID. Never retry creation automatically. Chat is still available.',
    }[code])
    this.code = code
    this.name = 'TerminalError'
  }
}

/** Socket adapter only: the existing Connection and Gateway own the wire protocol. */
class AuthenticatedSocket implements ConnectionWebSocket {
  private readonly events = new EventTarget()
  private socket?: WebSocket
  private state = 0
  get readyState(): number { return this.socket?.readyState ?? this.state }

  constructor(url: string, authenticate: () => Promise<string>, signal: AbortSignal) {
    void authenticate().then(cookie => {
      if (this.state !== 0 || signal.aborted) return
      const socket = this.socket = new WebSocket(url, { headers: { cookie } })
      // Node's EventEmitter error must be contained even during CONNECTING disposal.
      socket.on('error', () => { this.events.dispatchEvent(new Event('error')) })
      socket.on('open', () => { this.events.dispatchEvent(new Event('open')) })
      socket.on('close', () => {
        this.state = 3
        this.events.dispatchEvent(new Event('close'))
      })
      socket.on('message', data => {
        this.events.dispatchEvent(new MessageEvent('message', { data: data.toString() }))
      })
    }).catch(() => {
      if (this.state !== 0) return
      this.state = 3
      this.events.dispatchEvent(new Event('error'))
      this.events.dispatchEvent(new Event('close'))
    })
  }

  addEventListener: ConnectionWebSocket['addEventListener'] = (event, listener, options) => {
    this.events.addEventListener(event, listener as EventListener, options)
  }

  removeEventListener: ConnectionWebSocket['removeEventListener'] = (event, listener) => {
    this.events.removeEventListener(event, listener as EventListener)
  }

  send(data: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new TerminalError('connection')
    this.socket.send(data)
  }

  close(): void {
    if (this.state === 3) return
    this.state = 3
    if (this.socket) this.socket.close()
    else this.events.dispatchEvent(new Event('close'))
  }
}

export interface TerminalConnection {
  readonly sessionId: string
  readonly remote: ClientRemote
  readonly connection: ConnectionHandle
  /** Removes known transport secrets and terminal control sequences from display text. */
  display(text: string): string
  prompt(text: string, mode?: 'queue' | 'steer'): Promise<void>
  cancel(): Promise<void>
  /** Rejects archived Sessions before replacing the current attachment. */
  selectSession(sessionId: string): Promise<string>
  newSession(): Promise<string>
  fork(atSeq?: number): Promise<string>
  selectModel(selection: ModelSelection): Promise<void>
  command(line: string, signal?: AbortSignal): Promise<string>
  followJob(jobId: string): () => Promise<void>
  /** Client teardown only. Never cancels an Agent or kills a Host job. */
  dispose(): Promise<void>
}

/** Connect an independent answering Peer and attach to one Host-owned Session. */
export function connectTerminal(options: TerminalConnectionOptions): Promise<TerminalConnection> {
  return connect(options, true)
}

async function connect(options: TerminalConnectionOptions, interactive: boolean): Promise<TerminalConnection> {
  let privateUrl: URL
  try { privateUrl = new URL(options.url) } catch { throw new TerminalError('input') }
  const tokens = privateUrl.searchParams.getAll('token')
  if (!['http:', 'https:'].includes(privateUrl.protocol) || privateUrl.username || privateUrl.password
    || tokens.length !== 1 || !tokens[0] || typeof options.cwd !== 'string' || !options.cwd.trim()
    || (options.sessionId !== undefined && (typeof options.sessionId !== 'string' || !options.sessionId.trim()))
    || (options.sessionId !== undefined && options.continueSession)) throw new TerminalError('input')
  const token = tokens[0]
  const base = new URL('./', privateUrl)
  base.search = ''
  base.hash = ''
  const lifetime = new AbortController()
  const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal
  if (signal.aborted) throw new TerminalError('closed')
  const secrets = new Set([token, encodeURIComponent(token)])
  let cookie = ''
  let authenticating: Promise<string> | undefined
  const display = (text: string): string => {
    for (const secret of secrets) if (secret) text = text.split(secret).join('[redacted]')
    return stripVTControlCharacters(text)
      .replace(/([?&](?:token|key|api_key|access_token)=)[^\s&#]*/gi, '$1[redacted]')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
  }
  const authenticate = (): Promise<string> => {
    if (authenticating) return authenticating
    authenticating = (async () => {
      const url = new URL('connect', base)
      url.searchParams.set('token', token)
      url.searchParams.set('interactions', interactive ? 'answer' : 'none')
      try {
        const response = await fetch(url, {
          redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        })
        const cookies = response.headers.getSetCookie().map(value => value.split(';', 1)[0]!)
        await response.body?.cancel()
        if (response.status !== 302 || cookies.length === 0
          || cookies.some(value => !/^[!#$%&'*+.^_`|~\w-]+=[^\r\n;]*$/.test(value))) {
          throw new TerminalError('connection')
        }
        cookie = cookies.join('; ')
        secrets.add(cookie)
        for (const entry of cookies) secrets.add(entry.slice(entry.indexOf('=') + 1))
        return cookie
      } catch { throw new TerminalError(signal.aborted ? 'closed' : 'connection') }
    })().finally(() => { authenticating = undefined })
    return authenticating
  }
  const ctx = new Context()
  // Gateway's native LoaderReadiness barrier defers pending replay until selection finishes.
  let startInteractions!: () => void
  const readiness = new Promise<void>(resolve => { startInteractions = resolve })
  ctx.provide('loader', { await: () => readiness })
  let currentId: SessionId | undefined
  let scope: Context | undefined
  let opening: { id: SessionId; scope: Context; ready: Promise<void> } | undefined
  let scopeLifetime = new AbortController()
  let journal: SessionEventStream | undefined
  let control: SessionControlStream | undefined
  const observations = new Set<() => Promise<void>>()
  let closing: Promise<void> | undefined
  const emit = (event: TerminalEvent): void => { if (!signal.aborted) options.onEvent?.(event) }
  const failed = (): void => { emit({ type: 'error', error: new TerminalError('request') }) }
  const dispose = (): Promise<void> => {
    if (closing) return closing
    lifetime.abort()
    options.signal?.removeEventListener('abort', aborted)
    closing = (async () => {
      await Promise.allSettled([journal?.dispose(), control?.dispose(), ...[...observations].map(stop => stop())])
      await ctx.fiber.dispose()
    })()
    return closing
  }
  const aborted = (): void => { void dispose() }
  options.signal?.addEventListener('abort', aborted, { once: true })
  const live = (): SessionId => {
    if (signal.aborted) throw new TerminalError('closed')
    if (!currentId) throw new TerminalError('input')
    return currentId
  }
  const selectedScope = async (request: { agent?: Context; signal?: AbortSignal }): Promise<boolean> => {
    const ready = opening && request.agent === opening.scope ? opening.ready : undefined
    const waitingSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal
    if (ready && !waitingSignal.aborted) await new Promise<void>(resolve => {
      const finish = (): void => { waitingSignal.removeEventListener('abort', finish); resolve() }
      waitingSignal.addEventListener('abort', finish, { once: true })
      void ready.then(finish)
    })
    return !waitingSignal.aborted && scope !== undefined && request.agent === scope
  }
  const call = async <T>(operation: () => Promise<RemoteResult<T>>, mutating = false): Promise<T> => {
    if (signal.aborted) throw new TerminalError('closed')
    try {
      const result = await operation()
      if (!result.ok) throw new TerminalError(mutating ? 'uncertain' : 'request')
      return result.value
    } catch { throw new TerminalError(signal.aborted ? 'closed' : mutating ? 'uncertain' : 'request') }
  }
  try {
    await authenticate()
    if (signal.aborted) throw new TerminalError('closed')
    let socketCreated = false
    installConnection(ctx, { interactions: interactive ? 'answer' : 'none', transport: {
      streamBaseUrl: base.href,
      fetch: async (input, init) => {
        try {
          if (authenticating) await authenticating
          const headers = new Headers(init.headers)
          headers.set('cookie', cookie)
          const response = await fetch(new URL(input, base), {
            ...init, headers, redirect: 'error',
            signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
          })
          // A failed mutation is never replayed. A fresh Peer is established by the mux retry.
          if (response.status === 401) (ctx.get('connection') as unknown as ConnectionHandle).reconnect()
          return response
        } catch { throw new TerminalError('connection') }
      },
      createWebSocket: url => {
        const authenticateSocket = socketCreated ? authenticate : () => Promise.resolve(cookie)
        socketCreated = true
        return new AuthenticatedSocket(url, authenticateSocket, signal)
      },
    } })
    await ctx.plugin(registry)
    await ctx.plugin(gateway)
    for (const contribution of [sessionRemote, commandsRemote, jobsRemote, workspacesRemote, questionsRemote]) {
      const unmount = await ctx.remote.$mount(contribution)
      ctx.effect(() => unmount, 'terminal: remote')
    }
    ctx.typert.contexts.registerClient('agent', {
      identity: candidate => candidate === scope ? currentId : candidate === opening?.scope ? opening.id : undefined,
      resolve: id => id === currentId ? scope : id === opening?.id ? opening.scope : undefined,
    })
    if (interactive) ctx.remote.$on('user-questions/request', async (request, next) => {
      if (!options.onQuestion || !await selectedScope(request)) return next()
      let claim: ReturnType<ClientRemote['userQuestions']['attachWait']> | undefined
      let claimEnded: Promise<void> | undefined
      let remainingMs: number | undefined
      const claimLifetime = new AbortController()
      const claimSignal = AbortSignal.any([signal, scopeLifetime.signal, claimLifetime.signal,
        ...(request.signal ? [request.signal] : [])])
      try {
        if (request.wait?.timed) {
          claim = ctx.remote.userQuestions.attachWait(live(), request.wait.callId, claimSignal)
          const iterator = claim[Symbol.asyncIterator]()
          const first = await iterator.next()
          if (first.done) return next()
          remainingMs = first.value.remainingMs
          claimEnded = (async () => {
            try { await iterator.next() } finally { claimLifetime.abort(); claim?.dispose() }
          })()
          // Keep the claim through Gateway's later delivery of the answer.
          void claimEnded.catch(() => {})
        }
        if (claimSignal.aborted) throw claimSignal.reason
        const answerLifetime = new AbortController()
        let rejectEnded!: (reason: unknown) => void
        const ended = new Promise<never>((_resolve, reject) => { rejectEnded = reject })
        const canceled = (): void => { rejectEnded(claimSignal.reason) }
        claimSignal.addEventListener('abort', canceled, { once: true })
        const timeout = remainingMs === undefined ? undefined : setTimeout(() => {
          const error = Object.assign(new Error('ask_user_question timed out before the user answered'), {
            name: 'UserQuestionError', code: 'ASK_TIMED_OUT',
          })
          rejectEnded(error)
          answerLifetime.abort(error)
        }, remainingMs)
        try {
          return await Promise.race([ended, options.onQuestion({ ...request,
            signal: AbortSignal.any([claimSignal, answerLifetime.signal]),
          })])
        } finally {
          clearTimeout(timeout)
          claimSignal.removeEventListener('abort', canceled)
          answerLifetime.abort()
        }
      } finally {
        if (!claimEnded) { claimLifetime.abort(); claim?.dispose() }
      }
    })
    if (interactive) ctx.remote.$on('approval/request', async (request, next) => {
      if (!options.onApproval || !await selectedScope(request)) return next()
      return options.onApproval({ ...request, signal: AbortSignal.any([signal, scopeLifetime.signal,
        ...(request.signal ? [request.signal] : [])]) })
    })
    const connection = ctx.get('connection') as unknown as ConnectionHandle
    ctx.effect(() => connection.state.subscribe(() => {
      emit({ type: 'state', state: connection.state.getSnapshot() ?? 'connecting' })
    }), 'terminal: state')
    const archivedSessions = async (): Promise<readonly SessionId[]> => {
      const stream = ctx.remote.workspace.follow(AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
      try {
        const first = await stream[Symbol.asyncIterator]().next()
        if (first.done || first.value.type !== 'baseline') throw new TerminalError('request')
        return first.value.value.archivedSessionIds
      } catch { throw new TerminalError(signal.aborted ? 'closed' : 'request') }
      finally { stream.dispose() }
    }
    let recoverOnSelect = false
    const recover = async (id: SessionId): Promise<void> => {
      try {
        const value = await call(() => ctx.remote.commands.execute(id, '/patchcage {"action":"recover"}', [], signal), true)
        if (!value || value.result.kind !== 'success') throw new TerminalError('recovery')
        const result = JSON.parse(value.result.text ?? '')
        if (result?.ok !== true || typeof result.data?.uncertain_creations !== 'number'
          || !Number.isSafeInteger(result.data.uncertain_creations) || result.data.uncertain_creations < 0) throw new TerminalError('recovery')
        if (result.data.uncertain_creations > 0) {
          emit({ type: 'error', error: new TerminalError('recovery-uncertain') })
          return
        }
        if (!Array.isArray(result.data.jobs) || !Array.isArray(result.data.deferred) || !Array.isArray(result.data.mismatched)
          || result.data.deferred.length > 0 || result.data.mismatched.length > 0) throw new TerminalError('recovery')
      } catch { emit({ type: 'error', error: new TerminalError('recovery') }) }
    }
    const selectSession = async (id: string): Promise<string> => {
      if (!id.trim()) throw new TerminalError('input')
      if (signal.aborted) throw new TerminalError('closed')
      if (!interactive) {
        if ((await archivedSessions()).includes(id as SessionId)) throw new TerminalError('archived')
        const stream = ctx.remote.session.follow({ address: { kind: 'session', sessionId: id as SessionId },
          maxMessages: 30 }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
        try {
          const first = await stream[Symbol.asyncIterator]().next()
          if (first.done || first.value.type !== 'snapshot') throw new TerminalError('request')
          currentId = id as SessionId
          return id
        } finally { stream.dispose() }
      }
      let finishOpening!: () => void
      const candidate = { id: id as SessionId, scope: ctx.extend({}),
        ready: new Promise<void>(resolve => { finishOpening = resolve }) }
      opening = candidate
      let committed = false
      const openingChanges: SessionJournalChange[] = []
      const openingJournal: SessionEventStream = new SessionEventStream(ctx.remote, { kind: 'session', sessionId: id as SessionId }, {
        publish: change => {
          if (!committed) openingChanges.push(change)
          else if (journal === openingJournal) emit({ type: 'journal', sessionId: id, change })
        },
        failed: () => { if (journal === openingJournal) failed() },
      })
      const abortOpening = (): void => { void openingJournal.dispose() }
      signal.addEventListener('abort', abortOpening, { once: true })
      // Opening a candidate must not detach the current Session or publish its history.
      const timeout = setTimeout(abortOpening, 15_000)
      try {
        if ((await archivedSessions()).includes(id as SessionId)) throw new TerminalError('archived')
        await openingJournal.open({ maxMessages: 30 })
        if (signal.aborted) throw new TerminalError('closed')
        scopeLifetime.abort()
        scopeLifetime = new AbortController()
        await journal?.dispose()
        await control?.dispose()
        await Promise.all([...observations].map(stop => stop()))
        if (signal.aborted) throw new TerminalError('closed')
        currentId = id as SessionId
        scope = candidate.scope
        journal = openingJournal
        committed = true
        for (const change of openingChanges) emit({ type: 'journal', sessionId: id, change })
        openingChanges.length = 0
      } catch (error) {
        await openingJournal.dispose()
        throw error instanceof TerminalError ? error : new TerminalError(signal.aborted ? 'closed' : 'connection')
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abortOpening)
        if (opening === candidate) opening = undefined
        finishOpening()
      }
      control = createSessionControlStream(ctx.remote, {
        accept: frame => {
          const projections: SessionProjectionBaseline | undefined = frame.type === 'baseline'
            ? frame.value.projections[id as SessionId]
            : frame.sessionId === id ? { asOfSeq: frame.seq, values: { [frame.key]: frame.value } } : undefined
          if (!projections) return
          emit({ type: 'projections', sessionId: id, projections })
          const view = projections.values.userQuestions
          if (view) emit({ type: 'questions', questions: view.active })
        }, failed,
      })
      control.start()
      const rows = ctx.remote.$stream({ name: 'terminal jobs',
        open: s => ctx.remote.job.list({ sessionId: id as SessionId }, s),
        ended: () => new RemoteStreamCarrierError('job roster ended') })
      const stopRows = async (): Promise<void> => { observations.delete(stopRows); await rows.dispose() }
      observations.add(stopRows)
      void (async () => {
        try { for await (const item of rows) { emit({ type: 'jobs', frame: item.value }); item.accept() } }
        catch { if (!rows.signal.aborted) failed() }
      })()
      if (recoverOnSelect) await recover(currentId)
      return id
    }
    const newSession = async (): Promise<string> => {
      const { workspace } = await call(() => ctx.remote.workspace.create({ path: options.cwd }), true)
      const value = await call(() => ctx.remote.session.create({ workspaceId: workspace.workspaceId }), true)
      return selectSession(value.sessionId)
    }
    const fork = async (atSeq?: number): Promise<string> => {
      const value = await call(() => ctx.remote.session.fork({ sessionId: live(),
        ...(atSeq === undefined ? {} : { atSeq }) }), true)
      return selectSession(value.sessionId)
    }
    const client: TerminalConnection = {
      get sessionId() { return live() }, remote: ctx.remote, connection, display, selectSession, newSession, fork,
      async prompt(text, mode = 'queue') {
        if (!text.trim()) throw new TerminalError('input')
        await call(() => ctx.remote.session.prompt({ sessionId: live(),
          requestId: randomUUID() as SessionRequestId, mode, content: [{ type: 'text', text }] }, signal), true)
      },
      async cancel() { await call(() => ctx.remote.session.cancel({ sessionId: live() }), true) },
      async selectModel(selection) {
        await call(() => ctx.remote.session.selectModel({ ...selection, sessionId: live() }), true)
      },
      async command(line, requestSignal) {
        const commandSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal
        const value = await call(() => ctx.remote.commands.execute(live(), line, [], commandSignal), true)
        if (!value) throw new TerminalError('input')
        return display(value.result.text ?? '')
      },
      followJob(jobId) {
        const id = live()
        let from: number | undefined
        const stream = ctx.remote.$stream({ name: 'terminal job output',
          open: s => ctx.remote.job.follow({ sessionId: id, jobId: jobId as JobId,
            ...(from === undefined ? {} : { from }) }, s),
          ended: () => new RemoteStreamCarrierError('job output ended') })
        const stop = async (): Promise<void> => { observations.delete(stop); await stream.dispose() }
        observations.add(stop)
        void (async () => {
          try {
            for await (const item of stream) {
              if (item.value.type === 'opened') { from = item.value.from; item.accept() }
              if (item.value.type === 'output') from = item.value.next
              emit({ type: 'job', jobId, frame: item.value })
              if (item.value.type === 'status') break
            }
          } catch { if (!stream.signal.aborted) failed() }
          finally { await stop() }
        })()
        return stop
      },
      dispose,
    }
    let id = options.sessionId
    if (options.continueSession) {
      const list = await call(() => ctx.remote.session.list({}, signal))
      const archived = new Set(await archivedSessions())
      id = [...list.items].filter(row => row.cwd === options.cwd && row.origin !== 'subagent'
        && !archived.has(row.sessionId))
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.sessionId
    }
    if (options.fork && !id) throw new TerminalError('input')
    if (id) await selectSession(id)
    else await newSession()
    if (options.fork) await fork()
    if (options.modelSelection) await client.selectModel(options.modelSelection)
    if (options.name) await call(() => ctx.remote.session.rename({ sessionId: live(), title: options.name! }), true)
    // Preparation and an initial fork's source are not interactive attachments.
    recoverOnSelect = interactive
    startInteractions()
    if (interactive) await recover(live())
    return client
  } catch (error) {
    await dispose()
    throw error instanceof TerminalError ? error : new TerminalError('connection')
  }
}

/** Prepare browser/terminal identity without submitting a prompt or retaining a client. */
export async function prepareSession(options: TerminalConnectionOptions): Promise<string> {
  const client = await connect(options, false)
  try { return client.sessionId } finally { await client.dispose() }
}
