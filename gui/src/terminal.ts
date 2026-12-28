import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem, PendingUserQuestion } from '@deepseek-ai/dsh-user-questions/types'
import type { ModelSelection, SessionProjectionBaseline } from '@deepseek-ai/dsh-api-session-controller/types'
import { expandAssistantStream, type AssistantStreamRecord } from '@deepseek-ai/dsh-llm/assistant-stream'
import {
  connectTerminal, TerminalError, type TerminalConnection, type TerminalConnectionOptions,
  type TerminalEvent,
} from './terminal-connection.js'

export { connectTerminal, prepareSession, TerminalError } from './terminal-connection.js'
export type { TerminalConnection, TerminalConnectionOptions, TerminalEvent } from './terminal-connection.js'

export interface TerminalOptions extends TerminalConnectionOptions {
  initialPrompt?: string
  input?: Readable
  output?: Writable
  view?: TerminalView
  browserSignIn?: string
}

/** One transcript row; the renderer owns presentation, the caller owns the text. */
export type TranscriptRow =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'assistant-end' }
  | { kind: 'tool'; name: string; detail?: string }
  | { kind: 'tool-result'; text: string }
  | { kind: 'notice'; text: string; level?: 'info' | 'error' }

/** Local presentation only. The native connection remains the owner of every operation. */
export interface TerminalView {
  write(text: string): void
  /** Structured transcript row; views without it fall back to `write`. */
  item?(row: TranscriptRow): void
  prompt(label: string): void
  onLine(listener: (text: string) => void): void
  onClose(listener: () => void): void
  close(): void
  clear(): void
  status(key: string, value: string): void
  choose(title: string, choices: readonly { value: string; label: string; description?: string }[], signal?: AbortSignal): Promise<string | undefined>
}

interface InputRequest {
  text: string
  accept(line: string): boolean
  cancel(): void
}

/** Attach a terminal view to the Host Agent. Importing this module performs no work. */
export async function runTerminal(options: TerminalOptions): Promise<void> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const view = options.view
  const lifetime = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
  let client: TerminalConnection | undefined
  let stopped = false
  const requests: InputRequest[] = []
  let pendingQuestions: readonly PendingUserQuestion[] = []
  let jobs: Extract<TerminalEvent, { type: 'jobs' }>['frame']['jobs'] = []
  let lastSeq = -1
  let journalSession: string | undefined
  let activeAttempt: { attemptId: string; turn: number; step: number } | undefined
  let streamedText = ''
  let projectionSession: string | undefined
  let selectedModel: ModelSelection | undefined
  let sandboxInput: AbortController | undefined
  const displayedProjections = new Map<string, { seq: number; text: string }>()
  const bufferedEvents: TerminalEvent[] = []
  const chunks = new Map<string, number>()
  const rl = view ? undefined : createInterface({ input, output, terminal: Boolean((input as NodeJS.ReadStream).isTTY) })
  const write = (text: string): void => {
    const safe = client?.display(text) ?? safeText(text)
    if (view) view.write(safe)
    else output.write(safe)
  }
  const emit = (row: TranscriptRow): boolean => {
    if (view?.item === undefined) return false
    view.item(row)
    return true
  }
  const showBrowser = (): void => {
    if (!client) return
    const clean = new URL(options.url)
    clean.hash = new URLSearchParams({ patchcageSession: client.sessionId }).toString()
    clean.search = ''
    clean.searchParams.set('patchcage-open', client.sessionId)
    if (options.browserSignIn) write(`Browser sign-in shortcut: ${options.browserSignIn}\n`)
    write(`Browser (returning, needs the sign-in cookie): ${clean.href}\n`)
  }
  const status = (key: string, text: string): void => { view?.status(key, client?.display(text) ?? safeText(text)) }
  const prompt = (): void => {
    if (stopped) return
    if (view) { view.prompt(requests.length ? 'Answer' : 'Message'); return }
    if (!((input as NodeJS.ReadStream).isTTY)) return
    rl?.setPrompt(requests.length ? 'answer> ' : '> ')
    rl?.prompt(true)
  }
  const showRequest = (): void => {
    if (requests[0]) write(`\n${requests[0].text}\n`)
    prompt()
  }
  const ask = <T>(text: string, parse: (line: string) => T | undefined, abort?: AbortSignal): Promise<T> => {
    return new Promise((resolve, reject) => {
      const remove = (): void => {
        const index = requests.indexOf(request)
        if (index !== -1) requests.splice(index, 1)
        abort?.removeEventListener('abort', cancel)
        if (index === 0) showRequest()
      }
      const cancel = (): void => { remove(); reject(new TerminalError('closed')) }
      const request: InputRequest = {
        text, cancel,
        accept(line) {
          const value = parse(line)
          if (value === undefined) { write('Enter one of the displayed answers.\n'); return false }
          remove()
          resolve(value)
          return true
        },
      }
      if (signal.aborted || abort?.aborted) { reject(new TerminalError('closed')); return }
      abort?.addEventListener('abort', cancel, { once: true })
      requests.push(request)
      if (requests.length === 1) showRequest()
    })
  }
  const question = async (item: AskUserQuestionItem, abort?: AbortSignal): Promise<AskUserQuestionAnswerItem> => {
    const labels = item.options?.map(option => option.label) ?? []
    const exact = labels.length === 2 && labels.includes('yes') && labels.includes('no')
    const menu = item.options?.map((option, i) => `${i + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`).join('\n')
    return ask(`${item.question}${item.detail ? `\n${item.detail}` : ''}${menu ? `\n${menu}` : ''}${exact ? '\nType exactly yes or no.' : ''}`, line => {
      if (!line.trim()) return undefined
      if (exact) return labels.includes(line) ? { id: item.id, selected: [line] } : undefined
      const values = item.multiSelect ? line.split(',').map(value => value.trim()) : [line]
      const selected = values.map(value => labels.includes(value) ? value : /^\d+$/.test(value) ? labels[Number(value) - 1] : undefined)
      if (selected.every((value): value is string => value !== undefined)) {
        return { id: item.id, selected: [...new Set(selected)] }
      }
      return { id: item.id, selected: [], custom: line }
    }, abort)
  }
  const projections = (sessionId: string, block: SessionProjectionBaseline): void => {
    if (projectionSession !== sessionId) { projectionSession = sessionId; displayedProjections.clear() }
    const show = (key: string, text: string): boolean => {
      const previous = displayedProjections.get(key)
      if (previous && previous.seq > block.asOfSeq) return false
      displayedProjections.set(key, { seq: block.asOfSeq, text })
      status(key === 'modelSelection' ? 'model' : 'prompt', text)
      if (previous?.text !== text) write(`\n${text}\n`)
      return true
    }
    const model = block.values.modelSelection
    if (model) {
      const selected = model.next ?? model.lastUsed
      if (show('modelSelection', selected
        ? `Model: ${selected.provider}/${selected.model}${selected.reasoningEffort ? ` [${selected.reasoningEffort}]` : ''}`
        : 'Model: not selected')) selectedModel = selected ?? undefined
    }
    const selected = record(block.values.patchcagePrompt).selected
    if (selected === null || typeof selected === 'string') {
      show('patchcagePrompt', `Prompt: ${selected ?? 'default'}`)
    }
  }
  const assistantText = (text: string, label: string): void => {
    const prefix = text.startsWith(streamedText) ? streamedText.length : 0
    // The renderer accumulates the block itself; the readline path still needs the delta.
    if (text.length > prefix && !emit({ kind: 'assistant', text: text.slice(prefix) })) {
      if (!prefix) write(`\n${label}: `)
      write(text.slice(prefix))
    }
    streamedText = text
  }
  const journal = (event: Extract<TerminalEvent, { type: 'journal' }>): void => {
    if (journalSession !== event.sessionId) {
      view?.clear()
      status('session', event.sessionId)
      status('model', 'Model: not selected — /model opens the picker')
      status('prompt', 'Prompt: default')
      selectedModel = undefined
      journalSession = event.sessionId
      lastSeq = -1
      chunks.clear()
      activeAttempt = undefined
      streamedText = ''
      pendingQuestions = []
    }
    const { change } = event
    if (change.type === 'replace' || change.type === 'prepend') {
      if (change.type === 'replace') {
        write(`\nSession ${event.sessionId} (host snapshot)\n`)
        if (change.page.projections) {
          pendingQuestions = change.page.projections.values.userQuestions?.active ?? []
          projections(event.sessionId, change.page.projections)
        }
        if (pendingQuestions.length) write(`${pendingQuestions.length} pending question(s). Use /questions.\n`)
      }
      // Keep the displayed prefix until a missed durable settlement is reconciled.
      for (const entry of change.entries) renderEvent(entry.event)
      const baseline = change.page.assistantStream?.activeAttempt
      if (baseline) {
        if (activeAttempt?.attemptId !== baseline.attemptId || activeAttempt.turn !== baseline.turn
          || activeAttempt.step !== baseline.step) streamedText = ''
        activeAttempt = baseline
        const text = expandAssistantStream(baseline.stream as unknown as AssistantStreamRecord[])
          .map(entry => chunkText(entry.chunk)).join('')
        assistantText(text, 'assistant (in progress)')
        chunks.set(baseline.attemptId, baseline.nextIndex)
      } else if (change.page.assistantStream) {
        if (streamedText && !emit({ kind: 'assistant-end' })) write('\n')
        activeAttempt = undefined
        streamedText = ''
      }
    } else if (change.type === 'append') renderEvent(change.entry.event)
    else if (change.type === 'assistant-stream') {
      const frame = change.frame
      if (frame.type === 'start') { activeAttempt = frame; streamedText = ''; chunks.set(frame.attemptId, 0) }
      if (frame.type === 'chunk' && activeAttempt?.attemptId === frame.attemptId
        && frame.index >= (chunks.get(frame.attemptId) ?? 0)) {
        const text = chunkText(frame.chunk)
        if (text && !emit({ kind: 'assistant', text })) {
          if (!streamedText) write('\nassistant: ')
          write(text)
        }
        if (text) streamedText += text
        chunks.set(frame.attemptId, frame.index + 1)
      }
      if (frame.type === 'end' && activeAttempt?.attemptId === frame.attemptId) {
        if (streamedText && !emit({ kind: 'assistant-end' })) write('\n')
        activeAttempt = undefined
        streamedText = ''
      }
    }
    if (!activeAttempt) prompt()
  }
  const renderEvent = (raw: unknown): void => {
    const event = record(raw)
    if (typeof event.seq !== 'number' || event.seq <= lastSeq) return
    lastSeq = event.seq
    const data = record(event.data)
    if (event.type === 'user/message') {
      const source = record(data.source)
      if (source.kind === 'user') {
        if (!emit({ kind: 'user', text: contentText(data.content) })) write(`\nyou: ${contentText(data.content)}\n`)
      } else if (source.form === 'notice') {
        const notice = typeof source.summary === 'string' ? source.summary : contentText(data.content)
        if (!emit({ kind: 'notice', text: `notice (${String(source.kind ?? 'context')}): ${notice}` })) {
          write(`\nnotice (${String(source.kind ?? 'context')}): ${notice}\n`)
        }
      }
    }
    if (event.type === 'assistant/message') {
      const text = contentText(record(data.message).content)
      if (event.surfaceOp === 'append' && activeAttempt && activeAttempt.turn === data.turn && activeAttempt.step === data.step) {
        assistantText(text, 'assistant')
        if (streamedText && !emit({ kind: 'assistant-end' })) write('\n')
        activeAttempt = undefined
        streamedText = ''
      } else if (emit({ kind: 'assistant', text })) {
        emit({ kind: 'assistant-end' })
        streamedText = ''
      } else write(`\nassistant: ${text}\n`)
    }
    if (event.type === 'tool/call') {
      const name = String(data.name ?? '')
      if (!emit({ kind: 'tool', name })) write(`\ntool: ${name}\n`)
    }
    if (event.type === 'tool/result') {
      const text = contentText(record(data.message).content)
      if (!emit({ kind: 'tool-result', text })) write(`\ntool result: ${text}\n`)
    }
  }
  const onEvent = (event: TerminalEvent): void => {
    if (!client) { bufferedEvents.push(event); return }
    options.onEvent?.(event)
    if (event.type === 'journal') journal(event)
    if (event.type === 'projections') projections(event.sessionId, event.projections)
    if (event.type === 'state') { status('connection', event.state); write(`\n[${event.state}]\n`) }
    if (event.type === 'error') {
      if (!emit({ kind: 'notice', text: event.error.message, level: 'error' })) write(`\n${event.error.message}\n`)
    }
    if (event.type === 'questions') pendingQuestions = event.questions
    if (event.type === 'jobs') { jobs = event.frame.jobs; status('jobs', `${jobs.length} host job(s)`); for (const job of jobs) {
      write(`\njob ${job.id}: ${job.status} ${job.label}${job.progress ? ` — ${job.progress}` : ''}\n`)
    } }
    if (event.type === 'job') {
      if (event.frame.type === 'output') {
        if (event.frame.lossy) write('\n[older job output was evicted]\n')
        for (const chunk of event.frame.chunks) write(chunk.text)
      } else write(`\njob ${event.jobId}: ${event.frame.job.status}${event.frame.job.progress ? ` — ${event.frame.job.progress}` : ''}\n`)
    }
  }
  let finishRun!: () => void
  const finished = new Promise<void>(resolve => { finishRun = resolve })
  const stop = (): void => {
    if (stopped) return
    stopped = true
    lifetime.abort()
    for (const request of [...requests]) request.cancel()
    rl?.close()
    view?.close()
    finishRun()
  }
  signal.addEventListener('abort', stop, { once: true })
  rl?.on('close', stop)
  rl?.on('SIGINT', stop)
  view?.onClose(stop)
  const report = (error: unknown): void => { write(`\n${error instanceof TerminalError ? error.message : 'The terminal could not complete this request.'}\n`); prompt() }
  const line = async (text: string): Promise<void> => {
    if (text === '/quit' || text === '/exit') { stop(); return }
    if (text === '/cancel') {
      if (sandboxInput) sandboxInput.abort()
      else await client?.cancel()
      return
    }
    if (!client) { write('Connecting.\n'); return }
    if (!text.trim()) return
    const [command, ...args] = text.trim().split(/\s+/)
    if (command === '/help') write('/sessions  /resume ID  /new  /fork [SEQ]  /models  /model [PROVIDER MODEL [EFFORT]]\n/sandbox [check|run]  /artex [status|start|stop|task-list|list]  /browser\n/cancel  /commands  /jobs  /job ID  /kill ID  /questions  /workspaces  /quit\nSandbox Check needs no model. Run uses the selected model and exports a verified patch.\nOther slash commands execute on the host. Plain text queues a host prompt.\n')
    else if (command === '/browser') showBrowser()
    else if (command === '/sessions') {
      const result = await client.remote.session.list({}, signal)
      if (!result.ok) throw new TerminalError('request')
      if (view) {
        const choices = result.value.items.map(row => ({ value: row.sessionId,
          label: client!.display(row.sessionId), description: client!.display(`${row.running ? '[running] ' : ''}${row.cwd ?? ''}`) }))
        const id = await view.choose('Open Harness session', choices, signal)
        if (id && result.value.items.some(row => row.sessionId === id)) await client.selectSession(id)
      } else for (const row of result.value.items) write(`${row.sessionId} ${row.running ? '[running]' : ''} ${row.cwd ?? ''}\n`)
    } else if (command === '/resume' && args.length === 1) await client.selectSession(args[0]!)
    else if (command === '/new') await client.newSession()
    else if (command === '/fork') {
      const seq = args[0] === undefined ? undefined : Number(args[0])
      if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) throw new TerminalError('input')
      await client.fork(seq)
    } else if (command === '/model' && args.length === 0 && view) {
      const result = await client.remote.session.modelCatalog()
      if (!result.ok) throw new TerminalError('request')
      const models = result.value.groups.flatMap(group => group.models.map(model => ({ provider: group.id, model: model.id })))
      if (!models.length) { write('No models configured on the Harness host. Configure a provider in the browser settings.\n'); return }
      const choices = models.map((model, i) => ({ value: String(i), label: client!.display(`${model.provider}/${model.model}`) }))
      const picked = await view.choose('Select model for this Harness session', choices, signal)
      const selected = picked === undefined ? undefined : models[choices.findIndex(choice => choice.value === picked)]
      if (selected) {
        await client.selectModel(selected)
        selectedModel = selected
        status('model', `Model: ${selected.provider}/${selected.model}`)
      }
    } else if (command === '/models') {
      const result = await client.remote.session.modelCatalog()
      if (!result.ok) throw new TerminalError('request')
      for (const group of result.value.groups) for (const model of group.models) {
        write(`${group.id} ${model.id}${model.reasoning ? ` [${model.reasoning.efforts.map(e => e.id).join(', ')}]` : ''}\n`)
      }
    } else if (command === '/model' && args.length >= 2 && args.length <= 3) {
      const selection: ModelSelection = { provider: args[0]!, model: args[1]!, ...(args[2] ? { reasoningEffort: args[2] } : {}) }
      await client.selectModel(selection)
      selectedModel = selection
      status('model', `Model: ${selection.provider}/${selection.model}`)
    } else if (command === '/sandbox') {
      sandboxInput = new AbortController()
      const formSignal = AbortSignal.any([signal, sandboxInput.signal])
      let submitted = false
      try {
        let action: string | undefined = args[0]
        if (!action && view) action = await view.choose('Sandbox', [
          { value: 'check', label: 'Check Sandbox', description: 'Model-free baseline checks in Docker' },
          { value: 'run', label: 'Run and export verified patch', description: 'Use the selected model, repair, verify and clean replay' },
        ], formSignal)
        if (!action) return
        if (args.length > 1 || !['check', 'run'].includes(action)) {
          write('Usage: /sandbox [check|run]. Enter paths in the following prompts.\n'); return
        }
        if (action === 'run' && !selectedModel) {
          write('Select a model with /model before running a repair. Check Sandbox needs no model.\n'); return
        }
        const owner = client.sessionId
        const listing = await client.remote.session.list({}, formSignal)
        formSignal.throwIfAborted()
        if (!listing.ok) throw new TerminalError('request')
        const cwd = listing.value.items.find(row => row.sessionId === owner)?.cwd
        const repo = await ask(`Repository path${cwd ? ` [${client.display(cwd)}]` : ''}:`,
          value => value.trim() ? resolve(cwd ?? options.cwd, value) : cwd || undefined, formSignal)
        const manifest = await ask('Manifest path (absolute or relative to the repository):',
          value => value.trim() ? resolve(repo, value) : undefined, formSignal)
        const finding = await ask('Finding path (absolute or relative to the repository):',
          value => value.trim() ? resolve(repo, value) : undefined, formSignal)
        if (client.sessionId !== owner) throw new TerminalError('request')
        const request = { action, repo, manifest, finding,
          ...(action === 'run' ? { provider: selectedModel!.provider, model_id: selectedModel!.model } : {}) }
        submitted = true
        write(`${await client.command(`/patchcage ${JSON.stringify(request)}`, formSignal)}\n`)
      } catch (error) {
        if (formSignal.aborted && !signal.aborted) write(submitted
          ? 'Sandbox cancellation requested. Check the result before retrying.\n' : 'Sandbox input cancelled.\n')
        else throw error
      } finally { sandboxInput = undefined }
    } else if (command === '/artex') {
      let operation: string | undefined = args[0]
      if (!operation && view) operation = await view.choose('ARTEX stack', [
        { value: 'status', label: 'Status' }, { value: 'start', label: 'Start stack' },
        { value: 'stop', label: 'Stop stack' }, { value: 'task-list', label: 'List tasks' },
        { value: 'list', label: 'List findings' },
      ], signal)
      if (!operation) return
      if (args.length > 1 || !['status', 'start', 'stop', 'task-list', 'list'].includes(operation)) {
        write('Usage: /artex [status|start|stop|task-list|list]. Advanced operations use /patchcage.\n'); return
      }
      write(`${await client.command(`/patchcage ${JSON.stringify({ action: 'artex', operation })}`)}\n`)
    } else if (command === '/commands') {
      const result = await client.remote.commands.list(client.sessionId as Parameters<typeof client.remote.commands.list>[0])
      if (!result.ok) throw new TerminalError('request')
      for (const entry of result.value) write(`/${entry.name} — ${entry.description}\n`)
    } else if (command === '/job' && args.length === 1) client.followJob(args[0]!)
    else if (command === '/kill' && args.length === 1) {
      const result = await client.remote.job.kill({ sessionId: client.sessionId as Parameters<typeof client.remote.job.kill>[0]['sessionId'], jobId: args[0] as Parameters<typeof client.remote.job.kill>[0]['jobId'] })
      if (!result.ok) throw new TerminalError('uncertain')
    } else if (command === '/questions') {
      for (const pending of pendingQuestions) {
        const answers = []
        for (const item of pending.questions) answers.push(await question(item, signal))
        const result = await client.remote.userQuestions.answer(client.sessionId as Parameters<typeof client.remote.userQuestions.answer>[0], pending.callId, { answers })
        if (!result.ok || !result.value) throw new TerminalError('request')
      }
    } else if (command === '/workspaces') {
      const stream = client.remote.workspace.follow(signal)
      try { const first = await stream[Symbol.asyncIterator]().next(); if (!first.done) write(`${JSON.stringify(first.value)}\n`) }
      finally { stream.dispose() }
    } else if (command === '/jobs') {
      if (!jobs.length) write('No visible host jobs.\n')
      for (const job of jobs) write(`${job.id}: ${job.status} ${job.label}${job.progress ? ` — ${job.progress}` : ''}\n`)
    }
    else if (text.startsWith('/')) write(`${await client.command(text)}\n`)
    else await client.prompt(text)
    prompt()
  }
  let submissions = Promise.resolve()
  const submit = (text: string): void => {
    if (text === '/quit' || text === '/exit' || text === '/cancel') {
      void line(text).catch(report)
    } else if (requests[0]) requests[0].accept(text)
    else submissions = submissions.then(() => { if (!stopped) return line(text) }).catch(report)
  }
  rl?.on('line', submit)
  view?.onLine(submit)
  try {
    if (signal.aborted) return
    client = await connectTerminal({ ...options, signal, onEvent,
      onApproval: request => ask(`${request.displayReason?.en ?? request.reason ?? request.toolName}\nType exactly yes or no.`, value => value === 'yes' ? 'allowed-once' : value === 'no' ? 'rejected' : undefined, request.signal),
      onQuestion: async request => {
        const answers = []
        for (const item of request.questions) answers.push(await question(item, request.signal))
        return { answers }
      },
    })
    for (const event of bufferedEvents) onEvent(event)
    bufferedEvents.length = 0
    write('Attached. /help lists commands. /browser shows browser links. /quit disconnects this terminal.\n')
    showBrowser()
    prompt()
    if (options.initialPrompt?.trim()) {
      // Exactly one submission. Carrier failures surface an uncertain outcome.
      try { await client.prompt(options.initialPrompt) } catch (error) { report(error) }
    }
    await finished
  } finally {
    stop()
    signal.removeEventListener('abort', stop)
    await client?.dispose()
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? value.map(block => {
    const part = record(block)
    return part.type === 'text' && typeof part.text === 'string' ? part.text : ''
  }).join('') : ''
}

function chunkText(value: unknown): string {
  const chunk = record(value)
  return chunk.type === 'text-delta' && typeof chunk.text === 'string' ? chunk.text : ''
}

function safeText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/([?&](?:token|key|api_key|access_token)=)[^\s&#]*/gi, '$1[redacted]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}
