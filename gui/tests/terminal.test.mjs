import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import ts from 'typescript'

// Source-only fixture: no install, emitted artifacts, private config, or provider.
const root = fileURLToPath(new URL('../', import.meta.url))
const harness = resolve(root, '../../deepseek-harness')
const sibling = createRequire(pathToFileURL(resolve(harness, 'package.json')))
const { WebSocketServer } = sibling('ws')
const wsPath = sibling.resolve('ws')
const packages = {
  'api-gateway': 'api/gateway', 'client-connection': 'client/connection',
  'typert-registry': 'typert/registry', 'typert-protocol': 'typert/protocol',
  'api-session-controller': 'api/session-controller', 'api-job-controller': 'api/job-controller',
  'api-workspace-controller': 'api/workspace-controller', 'commands': 'interaction/commands',
  'user-questions': 'interaction/user-questions', 'user-approval': 'interaction/user-approval',
}
const links = new Map([...readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8')
  .matchAll(/'(@deepseek-ai\/[^']+)': link:([^\n]+)/g)]
  .map(([, name, path]) => [name, resolve(root, path)]))
for (const [name, path] of Object.entries(packages)) links.set(`@deepseek-ai/dsh-${name}`, resolve(harness, 'packages', path))
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'ws') return next(wsPath, context)
    if (specifier.startsWith('@deepseek-ai/')) {
      const [scope, name, ...leaf] = specifier.split('/')
      const location = links.get(`${scope}/${name}`)
      if (location) {
        const key = leaf.length ? `./${leaf.join('/')}` : '.'
        // Exercise current source for the connection, registry, gateway, and journal.
        if (key === './client' && ['dsh-api-gateway', 'dsh-client-connection', 'dsh-typert-registry'].includes(name)) {
          return next(pathToFileURL(resolve(location, 'src/client/index.ts')).href, context)
        }
        if (name === 'dsh-api-session-controller' && key === './client/transport') {
          return next(pathToFileURL(resolve(location, 'src/client/transport.ts')).href, context)
        }
        const pkg = JSON.parse(readFileSync(resolve(location, 'package.json'), 'utf8'))
        const entry = pkg.exports[key]
        const target = typeof entry === 'string' ? entry : entry?.node ?? entry?.default
        if (target) return next(pathToFileURL(resolve(location, target)).href, context)
      }
    }
    if (specifier.endsWith('.js') && context.parentURL?.startsWith(pathToFileURL(resolve(root, 'src')).href)) {
      const target = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
      if (existsSync(target)) return next(target.href, context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.ts') && !url.endsWith('.d.ts')) return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }
    return next(url, context)
  },
})
const { connectTerminal, prepareSession, runTerminal, TerminalError } = await import('../src/terminal.ts')
const { AssistantStreamAttempt } = await import(pathToFileURL(resolve(harness, 'packages/core/agent-loop/src/assistant-stream.ts')).href)
const { SessionAssistantStreamAccumulator } = await import(pathToFileURL(resolve(harness, 'packages/api/session-controller/src/assistant-stream.ts')).href)
const { TimedQuestionWait } = await import(pathToFileURL(resolve(harness, 'packages/interaction/user-questions/src/timed-wait.ts')).href)

test('terminal public API passes focused noEmit checking against installed sibling declarations', () => {
  const paths = { ws: [resolve(harness, 'packages/api/gateway/node_modules/@types/ws/index.d.ts')] }
  for (const [name, dir] of links) {
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'))
    for (const [key, entry] of Object.entries(pkg.exports)) if (typeof entry === 'object' && entry.types) {
      paths[name + (key === '.' ? '' : key.slice(1))] = [resolve(dir, entry.types)]
    }
  }
  const program = ts.createProgram([resolve(root, 'src/terminal.ts'), resolve(root, 'src/terminal-connection.ts')], {
    noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true,
    esModuleInterop: true, skipLibCheck: true, types: ['node'], paths,
  })
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, {
    getCanonicalFileName: x => x, getCurrentDirectory: () => root, getNewLine: () => '\n',
  }))
})

async function until(check) {
  const deadline = Date.now() + 4000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('fixture condition timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const recoveryCommand = '/patchcage {"action":"recover"}'
const recoveryResult = (data = {}) => ({ kind: 'success', text: JSON.stringify({ ok: true,
  data: { jobs: [], deferred: [], mismatched: [], uncertain_creations: 0, ...data } }) })

const fixtureCatalog = { default: { provider: 'fixture', model: 'model' },
  routableProviders: ['fixture'], failures: [], groups: [{ id: 'fixture', name: 'Fixture', models: [
    { id: 'model', name: 'Fixture model', reasoning: { efforts: [
      { id: 'high', name: 'High' }, { id: 'low', name: 'Low' },
    ] } },
  ] }] }

async function fixture({ recover = () => recoveryResult(), pending = [], beforeWorkspace = async () => {},
  catalog = fixtureCatalog, beforeList = async () => {},
  command = () => ({ kind: 'success', text: 'host command complete' }) } = {}) {
  const peers = new Map()
  const participation = new Map()
  const streams = new Map()
  const sessions = new Map([['shared', { records: [], cwd: '/fixture', updatedAt: 1 }]])
  const workspaces = new Map()
  const archivedSessionIds = []
  const calls = []
  const replies = []
  const waits = new Map()
  const sessionOpenings = new Map()
  const jobRows = new Map()
  let issued = 0
  let cancels = 0
  let losePrompt = false
  let baseline = { revision: 0 }
  let projections = { asOfSeq: -1, values: { userQuestions: { active: [], settled: [] } } }
  let assistantRevision = 0
  let attempts = 0
  const assistantState = new SessionAssistantStreamAccumulator()
  const send = (peer, streamId, value) => peer.send(JSON.stringify({ type: 'item', streamId, value }))
  const publish = (sessionId, event, deliver = true) => {
    const entry = { type: 'event', event }
    sessions.get(sessionId).records.push(entry)
    if (deliver) for (const [peer, open] of streams) for (const [id, stream] of open) {
      if (stream.endpoint === 'session/follow' && stream.payload.args.request.address.sessionId === sessionId) send(peer, id, entry)
    }
  }
  const notice = (seq, text) => ({ type: 'fixture/notice', seq, time: seq, ignorable: true, data: { text } })
  const snapshot = sessionId => {
    const records = sessions.get(sessionId).records
    return { type: 'snapshot', header: { version: 1, id: sessionId, createdAt: 0, isSeeded: false },
      cursor: records.at(-1)?.event.seq ?? -1, records,
      hasMore: false, projections, assistantStream: baseline }
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture')
    if (url.pathname === '/connect') {
      assert.ok(['answer', 'none'].includes(url.searchParams.get('interactions')))
      if (url.searchParams.get('token') !== 'fixture-secret') { response.writeHead(401); response.end('fixture-secret'); return }
      const cookie = `fixture=peer-${++issued}`
      peers.set(cookie, `peer-${issued}`)
      participation.set(cookie, url.searchParams.get('interactions'))
      response.writeHead(302, { location: './api/remote.mux', 'set-cookie': `${cookie}; HttpOnly; Path=/` })
      response.end()
      return
    }
    if (!peers.has(request.headers.cookie)) { response.writeHead(401); response.end(); return }
    let body = ''
    for await (const chunk of request) body += chunk
    const rpc = JSON.parse(body)
    const args = rpc.payload.args
    calls.push({ method: rpc.method, args, cookie: request.headers.cookie })
    let value
    if (rpc.method === 'workspace/create') {
      const existing = [...workspaces.values()].find(workspace => workspace.path === args.request.path)
      const workspace = existing ?? { workspaceId: `workspace-${workspaces.size + 1}`, path: args.request.path,
        title: 'Fixture workspace', sessionIds: [], createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z' }
      workspaces.set(workspace.workspaceId, workspace)
      value = { workspace, created: !existing }
    } else if (rpc.method === 'session/create') {
      const id = `new-${sessions.size}`
      const workspace = workspaces.get(args.request.workspaceId)
      sessions.set(id, { records: [], cwd: workspace?.path ?? args.request.cwd, updatedAt: Date.now() })
      workspace?.sessionIds.push(id)
      value = { sessionId: id }
    } else if (rpc.method === 'session/list') {
      await beforeList()
      value = { items: [...sessions].map(([sessionId, session]) => ({ sessionId, cwd: session.cwd,
        updatedAt: session.updatedAt, ...(session.origin ? { origin: session.origin } : {}),
        agentAvailable: true, running: false, blank: false })) }
    } else if (rpc.method === 'session/fork') {
      const id = `fork-${sessions.size}`
      sessions.set(id, { ...sessions.get(args.request.sessionId) })
      value = { sessionId: id }
    } else if (rpc.method === 'session/modelCatalog') value = catalog
    else if (rpc.method === 'session/selectModel') value = { selected: {
      provider: args.request.provider, model: args.request.model,
      ...(args.request.reasoningEffort ? { reasoningEffort: args.request.reasoningEffort } : {}) } }
    else if (rpc.method === 'session/rename') value = { title: args.request.title, seq: 0 }
    else if (rpc.method === 'session/cancel') { cancels++; value = { canceled: true } }
    else if (rpc.method === 'session/prompt') {
      const session = sessions.get(args.request.sessionId)
      publish(args.request.sessionId, notice(session.records.length, args.request.content[0].text))
      value = { accepted: true }
      if (losePrompt) {
        losePrompt = false
        request.socket.destroy()
        for (const peer of streams.keys()) peer.terminate()
        return
      }
    } else if (rpc.method === 'session/page') {
      value = { records: sessions.get(args.request.address.sessionId).records.filter(r => r.event.seq <= args.request.throughSeq), hasMore: false }
    } else if (rpc.method === '$events/result') {
      replies.push(args)
      const wait = waits.get(args.eventId)
      if (wait && args.outcome.kind !== 'next') wait.close(args.outcome.kind === 'rejected'
        ? Object.assign(new Error(args.outcome.error.message), args.outcome.error) : new Error('answered'))
      value = undefined
    } else if (rpc.method === 'commands/execute') {
      try {
        const result = args.line === recoveryCommand ? await recover(args) : await command(args, response)
        value = result && { commandId: 'command-1', result }
      } catch {
        response.writeHead(500)
        response.end('fixture transport failure')
        return
      }
    } else if (rpc.method === 'userQuestions/answer') value = true
    else {
      response.writeHead(500)
      response.end('fixture-secret')
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ type: 'server-response', rpcId: rpc.rpcId, result: { ok: true, ...(value === undefined ? {} : { value }) } }))
  })
  const mux = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    if (!peers.has(request.headers.cookie)) { socket.destroy(); return }
    mux.handleUpgrade(request, socket, head, peer => {
      const open = new Map()
      streams.set(peer, open)
      peer.on('error', () => {})
      peer.on('close', () => {
        for (const stream of open.values()) stream.lifetime.abort()
        streams.delete(peer)
      })
      peer.on('message', raw => {
        const frame = JSON.parse(raw.toString())
        if (frame.type === 'cancel') { open.get(frame.streamId)?.lifetime.abort(); open.delete(frame.streamId); return }
        if (frame.type !== 'open') return
        calls.push({ method: frame.endpoint, args: frame.payload.args, cookie: request.headers.cookie })
        const lifetime = new AbortController()
        open.set(frame.streamId, { ...frame, lifetime })
        if (frame.endpoint === '$events') {
          assert.equal(participation.get(request.headers.cookie), 'answer')
          send(peer, frame.streamId, { type: 'ready', clientId: peers.get(request.headers.cookie), host: { home: '/fixture-home' } })
          for (const event of pending) send(peer, frame.streamId, { type: 'waterfall', ...event })
        }
        if (frame.endpoint === 'session/follow') {
          const id = frame.payload.args.request.address.sessionId
          if (!sessions.has(id)) {
            peer.send(JSON.stringify({ type: 'error', streamId: frame.streamId,
              error: { code: 'session/not-found', message: 'fixture session missing', details: { sessionId: id } } }))
            open.delete(frame.streamId)
          }
          else if (sessionOpenings.get(id) === 'invalid') {
            const { assistantStream, ...invalid } = snapshot(id)
            send(peer, frame.streamId, invalid)
          } else if (sessionOpenings.get(id) !== 'hold') send(peer, frame.streamId, snapshot(id))
        }
        if (frame.endpoint === 'job/list') send(peer, frame.streamId, { type: 'rows',
          jobs: jobRows.get(frame.payload.args.request.sessionId) ?? [] })
        if (frame.endpoint === 'session/control') send(peer, frame.streamId, { type: 'baseline', value: { projections: {
          shared: projections,
        } } })
        if (frame.endpoint === 'workspace/follow') void beforeWorkspace().then(() => {
          if (peer.readyState === 1) send(peer, frame.streamId, { type: 'baseline', value: {
            items: [...workspaces.values()], archivedSessionIds: [...archivedSessionIds], pinnedSessionIds: [],
          } })
        })
        if (frame.endpoint === 'userQuestions/attachWait') {
          const wait = waits.get(frame.payload.args.callId)
          if (!wait) send(peer, frame.streamId, { remainingMs: 5000 })
          else void (async () => {
            for await (const value of wait.attach(lifetime.signal)) send(peer, frame.streamId, value)
            if (peer.readyState === 1) peer.send(JSON.stringify({ type: 'end', streamId: frame.streamId }))
            open.delete(frame.streamId)
          })()
        }
        if (frame.endpoint === 'job/follow') {
          const job = { id: 'bash-1', kind: 'bash', label: 'fixture job', owner: 'shared', status: 'running', startedAt: 0, output: { earliest: 0, total: 5 } }
          send(peer, frame.streamId, { type: 'opened', job, from: frame.payload.args.request.from ?? 0 })
          send(peer, frame.streamId, { type: 'output', chunks: [{ at: 0, text: 'hello' }], next: 5 })
          send(peer, frame.streamId, { type: 'status', job: { ...job, status: 'completed' } })
        }
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/?token=fixture-secret`
  return {
    url, calls, replies, publish, notice, sessions, workspaces, archivedSessionIds, sessionOpenings, jobRows, participation,
    setJobs(sessionId, jobs) {
      jobRows.set(sessionId, jobs)
      for (const [peer, open] of streams) for (const [id, stream] of open) {
        if (stream.endpoint === 'job/list' && stream.payload.args.request.sessionId === sessionId) {
          send(peer, id, { type: 'rows', jobs })
        }
      }
    },
    openSession(sessionId) {
      sessionOpenings.delete(sessionId)
      for (const [peer, open] of streams) for (const [id, stream] of open) {
        if (stream.endpoint === 'session/follow' && stream.payload.args.request.address.sessionId === sessionId) send(peer, id, snapshot(sessionId))
      }
    },
    failSession(sessionId) {
      for (const [peer, open] of streams) for (const [id, stream] of open) {
        if (stream.endpoint === 'session/follow' && stream.payload.args.request.address.sessionId === sessionId) {
          peer.send(JSON.stringify({ type: 'error', streamId: id,
            error: { code: 'session/not-found', message: 'fixture session missing', details: { sessionId } } }))
          open.delete(id)
        }
      }
    },
    activeStreams(endpoint) {
      return [...streams.values()].flatMap(open => [...open.values()]).filter(stream => stream.endpoint === endpoint)
    },
    get issued() { return issued }, get cancels() { return cancels },
    loseNextPrompt() { losePrompt = true }, setBaseline(value) { baseline = value },
    setProjections(value) { projections = value },
    projection(key, value, seq) {
      projections = { asOfSeq: seq, values: { ...projections.values, [key]: value } }
      for (const [peer, open] of streams) for (const [id, stream] of open) if (stream.endpoint === 'session/control') {
        send(peer, id, { type: 'projection', sessionId: 'shared', key, seq, value })
      }
    },
    assistant() {
      const attempt = new AssistantStreamAttempt('shared', ++attempts, () => ++assistantRevision, 1, attempts, frame => {
        const cursor = sessions.get('shared').records.at(-1)?.event.seq ?? -1
        assistantState.accept(frame, cursor)
        baseline = assistantState.snapshot()
        const wire = frame.type === 'start' ? { ...frame, startedAfterSeq: cursor } : frame
        for (const [peer, open] of streams) for (const [id, stream] of open) if (stream.endpoint === 'session/follow') {
          send(peer, id, { type: 'assistant-stream', frame: wire })
        }
      })
      attempt.start()
      return {
        text(text) { attempt.push({ type: 'text-delta', index: 0, text }) },
        commit() {
          attempt.settle('assistant/message', () => {
            const seq = sessions.get('shared').records.length
            publish('shared', { type: 'assistant/message', seq, time: 0, surfaceOp: 'append', data: {
              turn: attempt.turn, step: attempt.step, stream: attempt.stream,
              message: { id: `message-${seq}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'model' }, content: attempt.blocks() },
            } })
            return seq
          })
        },
      }
    },
    drop() { for (const peer of streams.keys()) peer.terminate() },
    question(event, eventId, request, agentId = 'shared') {
      for (const [peer, open] of streams) for (const [id, stream] of open) if (stream.endpoint === '$events') {
        send(peer, id, { type: 'waterfall', event, eventId, agentId, request })
      }
    },
    cancelQuestion(eventId) {
      for (const [peer, open] of streams) for (const [id, stream] of open) if (stream.endpoint === '$events') send(peer, id, { type: 'cancel', eventId })
    },
    timedQuestion(eventId, timeoutMs, agentId = 'shared') {
      const parent = new AbortController()
      const wait = new TimedQuestionWait(Date.now() + timeoutMs, parent.signal,
        Object.assign(new Error('ask_user_question timed out before the user answered'), { name: 'UserQuestionError', code: 'ASK_TIMED_OUT' }))
      waits.set(eventId, wait)
      wait.signal.addEventListener('abort', () => this.cancelQuestion(eventId), { once: true })
      this.question('user-questions/request', eventId, { wait: { callId: eventId, timed: true },
        questions: [{ id: 'choice', question: eventId, options: [{ label: 'yes' }, { label: 'no' }] }] }, agentId)
      return { wait, parent }
    },
    questionProjection(active) {
      this.projection('userQuestions', { active, settled: [] }, 0)
    },
    async close() {
      for (const wait of waits.values()) wait.close(new Error('fixture closed'))
      for (const peer of mux.clients) peer.terminate()
      await new Promise(resolve => mux.close(resolve))
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('independent answering peers share one Host session; commands, cancel, questions and jobs use that Host', { timeout: 10000 }, async () => {
  const host = await fixture()
  const events = []
  const otherEvents = []
  let terminal, browser
  try {
    terminal = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => events.push(e),
      onQuestion: async request => ({ answers: request.questions.map(q => ({ id: q.id, selected: ['yes'] })) }),
      onApproval: async () => 'allowed-once' })
    browser = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => otherEvents.push(e) })
    assert.equal(terminal.sessionId, browser.sessionId)
    await browser.prompt('from API peer')
    await until(() => [events, otherEvents].every(list => list.some(e => e.type === 'journal' && e.change.type === 'append')))
    assert.equal(host.sessions.size, 1)
    assert.equal(await terminal.command('/fixture'), 'host command complete')
    host.question('user-questions/request', 'question-1', { questions: [{ id: 'export', question: 'Export?', options: [{ label: 'yes' }, { label: 'no' }] }] })
    host.question('approval/request', 'approval-1', { toolName: 'fixture', reason: 'Approve operation?' })
    await until(() => host.replies.some(r => r.eventId === 'question-1' && r.outcome.kind === 'result'))
    assert.deepEqual(host.replies.find(r => r.eventId === 'question-1' && r.outcome.kind === 'result').outcome.value, { answers: [{ id: 'export', selected: ['yes'] }] })
    await until(() => host.replies.some(r => r.eventId === 'approval-1' && r.outcome.value === 'allowed-once'))
    terminal.followJob('bash-1')
    await until(() => events.some(e => e.type === 'job' && e.frame.type === 'output'))
    await terminal.cancel()
    assert.equal(host.cancels, 1)
    await terminal.dispose()
    assert.equal(host.cancels, 1)
    await browser.prompt('still attached')
    assert.equal(host.sessions.get('shared').records.length, 2)
    const promptCookies = host.calls.filter(c => c.method === 'session/prompt').map(c => c.cookie)
    assert.equal(new Set(promptCookies).size, 1)
    assert.ok(host.issued >= 2)
    host.questionProjection([{ callId: 'continued', state: 'continued', questions: [{ id: 'late', question: 'Continue?' }] }])
    await until(() => otherEvents.some(e => e.type === 'questions' && e.questions.length === 1))
  } finally { await terminal?.dispose(); await browser?.dispose(); await host.close() }
})

test('journal repairs gaps and reauthenticates after mux loss without replaying an uncertain prompt', { timeout: 10000 }, async () => {
  const host = await fixture()
  const changes = []
  let client
  try {
    host.publish('shared', host.notice(0, 'first'), false)
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => { if (e.type === 'journal') changes.push(e.change) } })
    host.publish('shared', host.notice(1, 'missed'), false)
    host.publish('shared', host.notice(2, 'tail'))
    await until(() => host.calls.some(c => c.method === 'session/page'))
    await until(() => changes.some(c => c.type === 'replace' && c.entries.some(entry => entry.event.seq === 2)))
    const replacements = changes.filter(c => c.type === 'replace').length
    const previous = host.issued
    host.loseNextPrompt()
    await assert.rejects(client.prompt('accept exactly once'), error => error instanceof TerminalError && error.code === 'uncertain' && !String(error).includes('fixture-secret'))
    await until(() => host.issued > previous && changes.filter(c => c.type === 'replace').length > replacements)
    assert.equal(host.calls.filter(c => c.method === 'session/prompt').length, 1)
    assert.ok(changes.at(-1).type === 'replace')
    assert.equal(client.display('fixture-secret ?token=another-secret \x1b[31mred\x1b[0m'), '[redacted] ?token=[redacted] red')
  } finally { await client?.dispose(); await host.close() }
})

const pendingInteractions = agentId => [
  { event: 'user-questions/request', eventId: `${agentId}-question`, agentId,
    request: { questions: [{ id: 'choice', question: 'Pending question?', options: [{ label: 'yes' }] }] } },
  { event: 'approval/request', eventId: `${agentId}-approval`, agentId,
    request: { toolName: 'fixture', reason: 'Pending approval?' } },
]

for (const fork of [false, true]) test(`pending interactions wait for the final attachment (fork=${fork})`, { timeout: 10000 }, async () => {
  const finalId = fork ? 'fork-1' : 'shared'
  const host = await fixture({ pending: [...pendingInteractions('shared'), ...(fork ? pendingInteractions(finalId) : [])] })
  const asked = []
  let client, connecting
  try {
    host.sessionOpenings.set(finalId, 'hold')
    connecting = connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', fork,
      onQuestion: async request => { asked.push(request.questions[0].question); return { answers: [{ id: 'choice', selected: ['yes'] }] } },
      onApproval: async request => { asked.push(request.reason); return 'allowed-once' } })
    await until(() => host.calls.some(c => c.method === 'session/follow' && c.args.request.address.sessionId === finalId))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(host.calls.filter(c => c.method === '$events').length, 0, 'no pending replay before the final journal opens')
    assert.deepEqual(host.replies, [])
    assert.deepEqual(asked, [])
    host.openSession(finalId)
    client = await connecting
    await until(() => host.replies.length === (fork ? 4 : 2))
    assert.equal(client.sessionId, finalId)
    assert.deepEqual(asked, ['Pending question?', 'Pending approval?'])
    assert.deepEqual(host.replies.filter(r => r.eventId.startsWith(`${finalId}-`)).map(r => r.outcome), [
      { kind: 'result', value: { answers: [{ id: 'choice', selected: ['yes'] }] } },
      { kind: 'result', value: 'allowed-once' },
    ])
    if (fork) assert.deepEqual(host.replies.filter(r => r.eventId.startsWith('shared-')).map(r => r.outcome.kind), ['next', 'next'])
    assert.deepEqual(host.calls.filter(c => c.method === 'commands/execute').map(c => c.args.agentId), [finalId])
  } finally { host.openSession(finalId); await connecting?.then(value => value.dispose(), () => {}); await client?.dispose(); await host.close() }
})

test('prepareSession selects, configures and forks passively without taking pending interactions', { timeout: 10000 }, async () => {
  const host = await fixture({ pending: pendingInteractions('shared') })
  try {
    const id = await prepareSession({ url: host.url, cwd: '/fixture', continueSession: true, fork: true,
      name: 'Fixture', modelSelection: { provider: 'fixture', model: 'model', reasoningEffort: 'high' },
      onQuestion: async () => { assert.fail('preparation must not answer questions') },
      onApproval: async () => { assert.fail('preparation must not answer approvals') } })
    assert.match(id, /^fork-/)
    assert.deepEqual([...host.participation.values()], ['none'])
    assert.deepEqual(host.replies, [])
    assert.ok(!host.calls.some(c => ['$events', 'session/control', 'job/list'].includes(c.method)))
    assert.equal(host.calls.filter(c => c.method === 'session/prompt').length, 0)
    assert.ok(!host.calls.some(c => c.method === 'commands/execute'))
    assert.equal(host.calls.find(c => c.method === 'session/selectModel').args.request.sessionId, id)
    assert.equal(host.calls.find(c => c.method === 'session/rename').args.request.title, 'Fixture')
    assert.equal(host.cancels, 0)
  } finally { await host.close() }
})

for (const options of [{ sessionId: 'shared' }, {}, { continueSession: true },
  { sessionId: 'shared', fork: true, name: 'Final fork', modelSelection: { provider: 'fixture', model: 'model' } }]) {
  test(`interactive attachment recovers only its final session: ${JSON.stringify(options)}`, { timeout: 10000 }, async () => {
    const events = []
    const host = await fixture({ recover: async args => {
      await until(() => host.activeStreams('job/list').some(s => s.payload.args.request.sessionId === args.agentId))
      assert.deepEqual(args.submittedAttachments, [])
      return recoveryResult()
    } })
    let client
    try {
      client = await connectTerminal({ url: host.url, cwd: '/fixture', ...options, onEvent: e => events.push(e) })
      const calls = host.calls.filter(c => c.method === 'commands/execute')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].args.line, recoveryCommand)
      assert.equal(calls[0].args.agentId, client.sessionId)
      assert.match(calls[0].cookie, /^fixture=peer-/)
      assert.deepEqual(events.filter(e => e.type === 'error'), [], 'no-op recovery stays quiet')
      if (options.fork) {
        assert.match(client.sessionId, /^fork-/)
        assert.ok(host.calls.findIndex(c => c.method === 'session/rename') < host.calls.indexOf(calls[0]))
        assert.ok(host.calls.findIndex(c => c.method === 'session/selectModel') < host.calls.indexOf(calls[0]))
      }
    } finally { await client?.dispose(); await host.close() }
  })
}

for (const [name, recover, uncertain = false] of [
  ['backend error', () => ({ kind: 'success', text: JSON.stringify({ ok: false,
    error: { kind: 'storage', message: 'fixture-secret https://private/?token=hidden \u001b[31m' } }) })],
  ['command error', () => ({ kind: 'error', text: 'fixture-secret https://private/?token=hidden' })],
  ['missing command', () => undefined],
  ['malformed JSON', () => ({ kind: 'success', text: 'fixture-secret' })],
  ['missing jobs', () => recoveryResult({ jobs: undefined })],
  ['missing deferred', () => recoveryResult({ deferred: undefined })],
  ['missing mismatched', () => recoveryResult({ mismatched: undefined })],
  ['missing uncertain count', () => recoveryResult({ uncertain_creations: undefined })],
  ['invalid uncertain count', () => recoveryResult({ uncertain_creations: '1' })],
  ['negative uncertain count', () => recoveryResult({ uncertain_creations: -1 })],
  ['fractional uncertain count', () => recoveryResult({ uncertain_creations: 0.5 })],
  ['deferred admission', () => recoveryResult({ jobs: ['artex-1'], deferred: [42] })],
  ['deployment mismatch', () => recoveryResult({ jobs: ['artex-1'], mismatched: [42] })],
  ['uncertain creation', () => recoveryResult({ uncertain_creations: 1, next: 'fixture-secret' }), true],
  ['mixed incomplete recovery', () => recoveryResult({ jobs: ['artex-1'], deferred: [42], mismatched: [43], uncertain_creations: 2,
    next: 'fixture-secret https://private/?token=hidden \u001b[31m' }), true],
  ['transport error', () => { throw new Error('fixture-secret') }],
]) test(`recovery ${name} keeps the successful attachment and reports a sanitized notice`, { timeout: 10000 }, async () => {
  const host = await fixture({ recover })
  const events = []
  let client
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => events.push(e) })
    assert.equal(client.sessionId, 'shared')
    assert.equal(await client.selectSession('next'), 'next')
    assert.equal(client.sessionId, 'next')
    await client.prompt('chat remains usable')
    assert.equal(host.calls.find(c => c.method === 'session/prompt').args.request.sessionId, 'next')
    const errors = events.filter(e => e.type === 'error').map(e => e.error)
    assert.equal(errors.length, 2)
    for (const error of errors) {
      assert.ok(error instanceof TerminalError)
      assert.equal(error.code, uncertain ? 'recovery-uncertain' : 'recovery')
      assert.equal(error.message, uncertain
        ? 'An ARTEX creation outcome is unknown. Check the task list and adopt a known task ID. Never retry creation automatically. Chat is still available.'
        : 'Could not recover ARTEX monitoring. Chat is still available.')
      assert.ok(!/fixture-secret|private|hidden|\u001b/.test(error.stack))
    }
    assert.equal(host.calls.filter(c => c.method === 'commands/execute').length, 2, 'No automatic retry or creation follows an incomplete receipt')
    assert.ok(host.activeStreams('session/follow').some(s => s.payload.args.request.address.sessionId === 'next'))
  } finally { await client?.dispose(); await host.close() }
})

test('later /resume recovers its session and renders failure without interrupting chat', { timeout: 10000 }, async () => {
  const host = await fixture({ recover: args => args.agentId === 'shared'
    ? recoveryResult()
    : { kind: 'success', text: JSON.stringify({ ok: false, error: { kind: 'storage', message: 'fixture-secret' } }) } })
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.'))
    input.write('/resume next\nchat after recovery failure\n')
    await until(() => host.calls.some(c => c.method === 'session/prompt'))
    assert.deepEqual(host.calls.filter(c => c.method === 'commands/execute').map(c => c.args.agentId), ['shared', 'next'])
    assert.equal(host.calls.find(c => c.method === 'session/prompt').args.request.sessionId, 'next')
    assert.ok(text.includes('Could not recover ARTEX monitoring. Chat is still available.'))
    // The launch token is printed on purpose, and only on the first-visit link.
    assert.ok(text.split('\n').every(line => !line.includes('fixture-secret') || line.startsWith('Browser (first visit):')),
      'the token stays on the first-visit link')
  } finally { input.end(); await running; await host.close() }
})

test('successful recovery reports admitted jobs through the existing roster', { timeout: 10000 }, async () => {
  const job = { id: 'artex-1', kind: 'artex', label: 'Recovered monitor', owner: 'shared',
    status: 'running', startedAt: 0, output: { earliest: 0, total: 0 } }
  const host = await fixture({ recover: async args => {
    await until(() => host.activeStreams('job/list').some(s => s.payload.args.request.sessionId === args.agentId))
    host.setJobs(args.agentId, [job])
    return recoveryResult({ jobs: [job.id] })
  } })
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.') && text.includes('job artex-1: running Recovered monitor'))
    assert.ok(!text.includes('Could not recover'))
    assert.ok(!text.includes('"job_id"'))
    assert.equal(host.jobRows.get('shared')[0].status, 'running', 'attachment does not await job completion')
  } finally { input.end(); await running; await host.close() }
})

test('disposal detaches observation without cancelling admitted recovery jobs or publishing late errors', { timeout: 10000 }, async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const job = { id: 'artex-1', kind: 'artex', label: 'Recovered monitor', owner: 'next',
    status: 'running', startedAt: 0, output: { earliest: 0, total: 0 } }
  const host = await fixture({ recover: async args => {
    if (args.agentId === 'shared') return recoveryResult()
    await until(() => host.activeStreams('job/list').some(s => s.payload.args.request.sessionId === 'next'))
    host.setJobs('next', [job])
    await held
    return { kind: 'error', text: 'fixture-secret late failure' }
  } })
  const events = []
  let client, switching
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => events.push(e) })
    switching = client.selectSession('next')
    await until(() => events.some(e => e.type === 'jobs' && e.frame.jobs.some(j => j.id === job.id)))
    assert.equal(client.sessionId, 'next')
    await client.dispose()
    const eventCount = events.length
    release()
    assert.equal(await switching, 'next')
    await until(() => host.activeStreams('job/list').length === 0)
    assert.equal(events.length, eventCount)
    assert.equal(host.jobRows.get('next')[0].status, 'running')
    assert.ok(!host.calls.some(c => c.method === 'session/cancel' || c.method === 'job/kill'))
  } finally { release(); await switching?.catch(() => {}); await client?.dispose(); await host.close() }
})

test('archive continuation skips newer archived, subagent and other-directory sessions', { timeout: 10000 }, async () => {
  const host = await fixture()
  let client
  try {
    host.sessions.set('archived', { records: [], cwd: '/fixture', updatedAt: 2 })
    host.sessions.set('child', { records: [], cwd: '/fixture', updatedAt: 3, origin: 'subagent' })
    host.sessions.set('other', { records: [], cwd: '/other', updatedAt: 4 })
    host.archivedSessionIds.push('archived')
    client = await connectTerminal({ url: host.url, cwd: '/fixture', continueSession: true })
    assert.equal(client.sessionId, 'shared')
    assert.equal(host.calls.filter(c => c.method === 'session/create').length, 0)
    assert.ok(!host.calls.some(c => c.method === 'session/follow' && c.args.request.address.sessionId === 'archived'))
  } finally { await client?.dispose(); await host.close() }
})

test('archive continuation creates a new session when all matching sessions are archived', { timeout: 10000 }, async () => {
  const host = await fixture()
  try {
    host.archivedSessionIds.push('shared')
    const id = await prepareSession({ url: host.url, cwd: '/fixture', continueSession: true })
    assert.match(id, /^new-/)
    assert.equal(host.calls.filter(c => c.method === 'session/create').length, 1)
    assert.ok(!host.calls.some(c => c.method === 'session/follow' && c.args.request.address.sessionId === 'shared'))
    assert.deepEqual(host.archivedSessionIds, ['shared'])
  } finally { await host.close() }
})

test('archived explicit resume rejects before attaching or forking, then permits a restored session', { timeout: 10000 }, async () => {
  const host = await fixture()
  try {
    host.archivedSessionIds.push('shared')
    await assert.rejects(prepareSession({ url: host.url, cwd: '/fixture', sessionId: 'shared', fork: true,
      name: 'Must not rename', modelSelection: { provider: 'fixture', model: 'model' } }),
    error => error instanceof TerminalError && error.code === 'archived' && /Restore/.test(error.message))
    assert.ok(!host.calls.some(c => ['session/follow', 'session/fork', 'session/selectModel', 'session/rename'].includes(c.method)))
    assert.deepEqual(host.archivedSessionIds, ['shared'])
    host.archivedSessionIds.length = 0
    assert.equal(await prepareSession({ url: host.url, cwd: '/fixture', sessionId: 'shared' }), 'shared')
  } finally { await host.close() }
})

for (const target of ['missing', 'invalid']) test(`failed resume to ${target} preserves the current attachment`, { timeout: 10000 }, async () => {
  const host = await fixture()
  const events = []
  let client
  try {
    if (target === 'invalid') {
      host.sessions.set(target, { records: [], cwd: '/fixture', updatedAt: 2 })
      host.sessionOpenings.set(target, 'invalid')
    }
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => events.push(e),
      onQuestion: async request => ({ answers: request.questions.map(q => ({ id: q.id, selected: ['yes'] })) }) })
    await assert.rejects(client.selectSession(target), error => error instanceof TerminalError)
    assert.deepEqual(host.calls.filter(c => c.method === 'commands/execute').map(c => c.args.agentId), ['shared'])
    assert.equal(client.sessionId, 'shared')
    assert.ok(!events.some(e => e.type === 'journal' && e.sessionId === target))
    await client.prompt('still attached')
    await until(() => events.some(e => e.type === 'journal' && e.change.type === 'append'))
    host.question('user-questions/request', 'after-failed-resume', { questions: [{ id: 'stay', question: 'Still here?' }] })
    await until(() => host.replies.some(r => r.eventId === 'after-failed-resume' && r.outcome.kind === 'result'))
    client.followJob('bash-1')
    await until(() => events.some(e => e.type === 'job' && e.frame.type === 'output'))
    assert.equal(host.calls.find(c => c.method === 'job/follow').args.request.sessionId, 'shared')
    await until(() => !host.activeStreams('session/follow').some(s => s.payload.args.request.address.sessionId === target))
  } finally { await client?.dispose(); await host.close() }
})

test('resume keeps the current attachment until the candidate snapshot opens', { timeout: 10000 }, async () => {
  const host = await fixture()
  const events = []
  let client, switching
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    host.sessionOpenings.set('next', 'hold')
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', onEvent: e => events.push(e) })
    switching = client.selectSession('next')
    await until(() => host.calls.some(c => c.method === 'session/follow' && c.args.request.address.sessionId === 'next'))
    assert.equal(client.sessionId, 'shared')
    assert.deepEqual(host.calls.filter(c => c.method === 'commands/execute').map(c => c.args.agentId), ['shared'])
    await client.prompt('before snapshot')
    await until(() => events.some(e => e.type === 'journal' && e.sessionId === 'shared' && e.change.type === 'append'))
    host.openSession('next')
    assert.equal(await switching, 'next')
    assert.equal(client.sessionId, 'next')
    assert.deepEqual(host.calls.filter(c => c.method === 'commands/execute').map(c => c.args.agentId), ['shared', 'next'])
    await client.prompt('after snapshot')
    assert.deepEqual(host.calls.filter(c => c.method === 'session/prompt').map(c => c.args.request.sessionId), ['shared', 'next'])
    await until(() => host.activeStreams('session/follow').length === 1)
  } finally { host.openSession('next'); await switching?.catch(() => {}); await client?.dispose(); await host.close() }
})

for (const outcome of ['open', 'fail', 'dispose', 'reconnect']) test(`candidate pending interactions wait for a warm selection: ${outcome}`, { timeout: 10000 }, async () => {
  let releaseArchive
  let archiveReady = Promise.resolve()
  const host = await fixture({ beforeWorkspace: () => archiveReady })
  const asked = []
  let client, switching
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    host.sessionOpenings.set('next', 'hold')
    client = await connectTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared',
      onQuestion: async request => { asked.push(request.questions[0].question); return { answers: [] } },
      onApproval: async request => { asked.push(request.reason); return 'allowed-once' } })
    archiveReady = new Promise(resolve => { releaseArchive = resolve })
    const archiveReads = host.calls.filter(c => c.method === 'workspace/follow').length
    switching = client.selectSession('next')
    // Observe the rejection immediately when the fixture later fails or disposes it.
    void switching.catch(() => {})
    await until(() => host.calls.filter(c => c.method === 'workspace/follow').length > archiveReads)
    for (const event of pendingInteractions('next')) host.question(event.event, event.eventId, event.request, event.agentId)
    host.question('user-questions/request', 'current-question', { questions: [{ id: 'stay', question: 'Current question?' }] })
    await until(() => host.replies.some(r => r.eventId === 'current-question'))
    assert.deepEqual(asked, ['Current question?'])
    assert.ok(!host.replies.some(r => r.eventId.startsWith('next-')), 'candidate requests remain pending while the current session answers')
    assert.equal(client.sessionId, 'shared')
    assert.equal(host.activeStreams('session/follow').length, 1)
    releaseArchive()
    await until(() => host.activeStreams('session/follow').some(s => s.payload.args.request.address.sessionId === 'next'))
    assert.equal(host.activeStreams('session/follow').length, 2)
    if (outcome === 'reconnect') {
      const eventStreams = host.calls.filter(c => c.method === '$events').length
      host.drop()
      await until(() => host.calls.filter(c => c.method === '$events').length > eventStreams)
      await until(() => host.activeStreams('session/follow').some(s => s.payload.args.request.address.sessionId === 'next'))
      for (const event of pendingInteractions('next')) host.question(event.event, event.eventId, event.request, event.agentId)
    }
    if (outcome === 'dispose') {
      await client.dispose()
      await assert.rejects(switching, error => error instanceof TerminalError && error.code === 'closed')
      assert.ok(!host.replies.some(r => r.eventId.startsWith('next-')))
    } else {
      if (outcome === 'open' || outcome === 'reconnect') host.openSession('next')
      else host.failSession('next')
      if (outcome === 'open' || outcome === 'reconnect') assert.equal(await switching, 'next')
      else await assert.rejects(switching, error => error instanceof TerminalError)
      await until(() => host.replies.filter(r => r.eventId.startsWith('next-')).length === 2)
      assert.deepEqual(host.replies.filter(r => r.eventId.startsWith('next-')).map(r => r.outcome.kind),
        outcome === 'fail' ? ['next', 'next'] : ['result', 'result'])
      assert.equal(client.sessionId, outcome === 'fail' ? 'shared' : 'next')
    }
    assert.deepEqual(asked, outcome === 'open' || outcome === 'reconnect'
      ? ['Current question?', 'Pending question?', 'Pending approval?'] : ['Current question?'])
  } finally { releaseArchive?.(); host.openSession('next'); await client?.dispose(); await switching?.catch(() => {}); await host.close() }
})

test('timed question expires through the native wait and withdraws readline input', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.'))
    const { wait } = host.timedQuestion('timed-expiry', 150)
    await until(() => text.includes('timed-expiry'))
    await until(() => host.replies.some(r => r.eventId === 'timed-expiry'))
    const reply = host.replies.find(r => r.eventId === 'timed-expiry')
    assert.equal(reply?.outcome.kind, 'rejected', JSON.stringify({ replies: host.replies, closed: wait.signal.aborted,
      remaining: wait.deadline - Date.now(), claims: host.activeStreams('userQuestions/attachWait').length }))
    assert.equal(reply.outcome.error.name, 'UserQuestionError')
    assert.equal(reply.outcome.error.code, 'ASK_TIMED_OUT')
    assert.equal(wait.signal.aborted, true)
    input.write('ordinary prompt after expiry\n')
    await until(() => host.calls.some(c => c.method === 'session/prompt'))
    assert.equal(host.calls.find(c => c.method === 'session/prompt').args.request.content[0].text, 'ordinary prompt after expiry')
  } finally { input.end(); await running; await host.close() }
})

test('timed question answer and host cancellation clear the terminal countdown', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.'))
    const answered = host.timedQuestion('timed-answer', 300)
    await until(() => text.includes('timed-answer'))
    input.write('yes\n')
    await until(() => host.replies.some(r => r.eventId === 'timed-answer'))
    assert.equal(host.replies.find(r => r.eventId === 'timed-answer').outcome.kind, 'result')
    assert.equal(answered.wait.signal.aborted, true)
    const canceled = host.timedQuestion('timed-cancel', 150)
    await until(() => text.includes('timed-cancel'))
    canceled.parent.abort()
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.equal(host.replies.filter(r => r.eventId === 'timed-answer').length, 1)
    assert.equal(host.replies.filter(r => r.eventId === 'timed-cancel').length, 0)
    input.write('ordinary prompt after cancellation\n')
    await until(() => host.calls.some(c => c.method === 'session/prompt'))
  } finally { input.end(); await running; await host.close() }
})

test('archived /resume preserves the current questions, jobs and reconnect deduplication until restore', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  let replacements = 0
  output.on('data', data => { text += data.toString() })
  host.sessions.set('archived', { records: [], cwd: '/fixture', updatedAt: 2 })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output,
    onEvent: e => { if (e.type === 'journal' && e.change.type === 'replace') replacements++ } })
  try {
    await until(() => text.includes('Attached.'))
    // Archive after attachment so /resume must read the current Host set.
    host.archivedSessionIds.push('archived')
    const attempt = host.assistant()
    attempt.text('archive prefix')
    host.questionProjection([{ callId: 'still-pending', state: 'continued',
      questions: [{ id: 'stay', question: 'Still pending?', options: [{ label: 'yes' }, { label: 'no' }] }] }])
    await until(() => text.includes('archive prefix'))
    input.write('/resume archived\n')
    await until(() => text.includes('Restore'))
    assert.ok(!host.calls.some(c => c.method === 'session/follow' && c.args.request.address.sessionId === 'archived'))
    input.write('/questions\n')
    await until(() => text.includes('Still pending?'))
    input.write('yes\n')
    await until(() => host.calls.some(c => c.method === 'userQuestions/answer'))
    assert.equal(host.calls.find(c => c.method === 'userQuestions/answer').args.agentId, 'shared')
    input.write('/job bash-1\n')
    await until(() => text.includes('hello'))
    assert.equal(host.calls.find(c => c.method === 'job/follow').args.request.sessionId, 'shared')
    host.drop()
    attempt.text(' restored suffix')
    attempt.commit()
    await until(() => replacements >= 2 && text.includes('restored suffix'))
    assert.equal(text.split('archive prefix').length - 1, 1)
    assert.equal(text.split('restored suffix').length - 1, 1)
    input.write('still shared\n')
    await until(() => host.calls.some(c => c.method === 'session/prompt'))
    assert.equal(host.calls.find(c => c.method === 'session/prompt').args.request.sessionId, 'shared')
    host.publish('archived', host.sessions.get('shared').records[0].event, false)
    host.archivedSessionIds.length = 0
    input.write('/resume archived\nrestored conversation\n')
    await until(() => host.calls.filter(c => c.method === 'session/prompt').length === 2)
    assert.equal(host.calls.filter(c => c.method === 'session/prompt')[1].args.request.sessionId, 'archived')
    assert.equal(text.split('archive prefix').length - 1, 2, 'a restored session renders its own history')
  } finally { input.end(); await running; await host.close() }
})

test('readline restores active assistant baseline, demands exact yes/no and disconnects without cancel', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  host.setBaseline({ revision: 3, activeAttempt: { attemptId: 'attempt-1', startedAfterSeq: -1, turn: 0, step: 0,
    nextIndex: 1, stream: [{ type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['active baseline'] }] } })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', initialPrompt: 'once', input, output })
  try {
    await until(() => text.includes('Attached.') && text.includes('active baseline'))
    host.question('approval/request', 'approval-exact', { toolName: 'fixture', reason: 'Fixture approval' })
    await until(() => text.includes('Type exactly yes or no.'))
    input.write('y\n')
    await until(() => text.includes('Enter one of the displayed answers.'))
    assert.equal(host.replies.length, 0)
    input.write('yes\n')
    await until(() => host.replies.some(r => r.eventId === 'approval-exact'))
    assert.equal(host.replies[0].outcome.value, 'allowed-once')
    input.write('/quit\n')
    await running
    assert.equal(host.cancels, 0)
    assert.equal(host.calls.filter(c => c.method === 'session/prompt').length, 1)
    // The launch token is printed on purpose, and only on the first-visit link.
    assert.ok(text.split('\n').every(line => !line.includes('fixture-secret') || line.startsWith('Browser (first visit):')),
      'the token stays on the first-visit link')
  } finally { input.end(); await running; await host.close() }
})

test('terminal shows native model and prompt projections once across attach, changes and reconnect', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  const events = []
  let text = ''
  output.on('data', data => { text += data.toString() })
  const previous = { provider: 'fixture', model: 'previous' }
  const selected = { provider: 'fixture', model: 'selected', reasoningEffort: 'high' }
  const prompt = { selected: 'fixture prompt', sha256: 'a'.repeat(64), compose: 'replace' }
  host.setProjections({ asOfSeq: -1, values: {
    userQuestions: { active: [], settled: [] },
    modelSelection: { next: selected, lastUsed: previous }, patchcagePrompt: prompt,
  } })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output, onEvent: e => events.push(e) })
  const count = value => text.split(value).length - 1
  try {
    await until(() => text.includes('Attached.') && events.some(e => e.type === 'questions'))
    assert.equal(count('Model: fixture/selected [high]'), 1)
    assert.equal(count('Prompt: fixture prompt'), 1)
    assert.ok(!text.includes('Model: fixture/previous'))
    host.projection('modelSelection', { next: null, lastUsed: selected }, 0)
    host.projection('patchcagePrompt', prompt, 1)
    const replacements = () => events.filter(e => e.type === 'journal' && e.change.type === 'replace').length
    const before = replacements()
    host.drop()
    await until(() => replacements() > before && events.filter(e => e.type === 'questions').length > 1)
    assert.equal(count('Model: fixture/selected [high]'), 1)
    assert.equal(count('Prompt: fixture prompt'), 1)
    host.projection('modelSelection', { next: null, lastUsed: previous }, 2)
    host.projection('patchcagePrompt', { selected: null, sha256: null, compose: null }, 3)
    await until(() => text.includes('Model: fixture/previous') && text.includes('Prompt: default'))
    host.projection('patchcagePrompt', { selected: null, sha256: null, compose: null }, 4)
    // A later journal/control baseline may arrive after a newer control update.
    host.setProjections({ asOfSeq: 1, values: {
      userQuestions: { active: [], settled: [] }, modelSelection: { next: selected, lastUsed: previous }, patchcagePrompt: prompt,
    } })
    const again = replacements()
    host.drop()
    await until(() => replacements() > again && events.filter(e => e.type === 'questions').length > 2)
    assert.equal(count('Model: fixture/selected [high]'), 1)
    assert.equal(count('Model: fixture/previous'), 1)
    assert.equal(count('Prompt: fixture prompt'), 1)
    assert.equal(count('Prompt: default'), 1)
    host.setProjections({ asOfSeq: 5, values: {
      userQuestions: { active: [], settled: [] }, modelSelection: { next: null, lastUsed: null },
      patchcagePrompt: { ...prompt, selected: 'restored prompt' },
    } })
    host.drop()
    await until(() => text.includes('Model: not selected') && text.includes('Prompt: restored prompt'))
    assert.equal(count('Prompt: restored prompt'), 1)
    assert.ok(!text.includes(prompt.sha256))
  } finally { input.end(); await running; await host.close() }
})

test('native user-message sources hide context and attribute job notices without filtering transport', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  const events = []
  let text = ''
  let replacements = 0
  output.on('data', data => { text += data.toString() })
  const message = (seq, content, source) => ({ type: 'user/message', seq, time: seq, surfaceOp: 'append',
    data: { id: `input-${seq}`, role: 'user', content: [{ type: 'text', text: content }], source } })
  const records = [
    message(0, 'typed before attachment', { kind: 'user' }),
    message(1, 'Current runtime context. Required fixture state.', { kind: 'runtime-context', form: 'snapshot',
      sections: [{ name: 'fixture', text: 'Required fixture state.' }] }),
    message(2, 'Background job bash-1 completed with full output.', { kind: 'tool-jobs', form: 'notice', summary: 'bash-1 completed' }),
    message(3, 'Injected instructions stay outside chat.', { kind: 'agent-instructions', form: 'instructions',
      changes: [{ action: 'set', scope: '/fixture', path: '/fixture/AGENTS.md' }] }),
  ]
  for (const record of records) host.publish('shared', record, false)
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output,
    onEvent: event => { events.push(event); if (event.type === 'journal' && event.change.type === 'replace') replacements++ } })
  try {
    await until(() => text.includes('Attached.'))
    const live = [
      message(4, 'typed after attachment', { kind: 'user' }),
      message(5, 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.', { kind: 'runtime-context' }),
      message(6, 'Background job bash-2 completed with full output.', { kind: 'tool-jobs', form: 'notice', summary: 'bash-2 completed' }),
    ]
    for (const record of live) host.publish('shared', record)
    await until(() => events.some(event => event.type === 'journal' && event.change.type === 'append' && event.change.entry.event.seq === 6))
    host.drop()
    await until(() => replacements >= 2)
    for (const content of ['typed before attachment', 'typed after attachment']) {
      assert.equal(text.split(`you: ${content}`).length - 1, 1)
    }
    assert.ok(!text.includes('Current runtime context'), 'runtime context must stay out of terminal chat')
    assert.ok(!text.includes('Injected instructions'))
    for (const id of ['bash-1', 'bash-2']) {
      assert.equal(text.split(`notice (tool-jobs): ${id} completed`).length - 1, 1)
    }
    assert.equal(text.split('you: ').length - 1, 2)
    const transported = events.filter(event => event.type === 'journal').flatMap(event =>
      event.change.type === 'replace' ? event.change.entries.map(entry => entry.event)
        : event.change.type === 'append' ? [event.change.entry.event] : [])
    for (const record of [...records, ...live]) assert.ok(transported.some(event => event.seq === record.seq
      && event.data.source.kind === record.data.source.kind))
  } finally { input.end(); await running; await host.close() }
})

test('TTY readline keeps native streamed words contiguous and restores answer prompts', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120 })
  const events = []
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output,
    onEvent: event => events.push(event) })
  try {
    await until(() => text.includes('Attached.'))
    const attempt = host.assistant()
    attempt.text('native ')
    await until(() => text.includes('assistant: native '))
    // A durable event between chunks must not redraw the input prompt either.
    host.publish('shared', host.notice(0, 'durable while streaming'))
    attempt.text('streamed ')
    await until(() => text.includes('streamed '))
    attempt.text('reply')
    await until(() => text.includes('reply'))
    assert.match(text, /assistant: native streamed reply$/)
    attempt.commit()
    await until(() => events.some(event => event.type === 'journal' && event.change.type === 'assistant-stream' && event.change.frame.type === 'end'))
    assert.equal(text.split('native streamed reply').length - 1, 1)
    assert.match(text.slice(text.indexOf('native streamed reply') + 'native streamed reply'.length), /> /)
    host.question('approval/request', 'tty-approval', { toolName: 'fixture', reason: 'TTY approval' })
    await until(() => text.includes('answer> '))
    input.write('yes\n')
    await until(() => host.replies.some(reply => reply.eventId === 'tty-approval'))
    assert.equal(host.replies.find(reply => reply.eventId === 'tty-approval').outcome.value, 'allowed-once')
    host.question('user-questions/request', 'tty-canceled', { questions: [{ id: 'cancel', question: 'TTY canceled question' }] })
    await until(() => text.includes('TTY canceled question'))
    const beforeCancel = text.length
    host.cancelQuestion('tty-canceled')
    await until(() => text.slice(beforeCancel).includes('> '))
    assert.ok(!text.slice(beforeCancel).includes('answer> '))
    input.write('ordinary prompt after TTY cancellation\n')
    await until(() => host.calls.some(call => call.method === 'session/prompt'))
    assert.equal(host.calls.find(call => call.method === 'session/prompt').args.request.content[0].text, 'ordinary prompt after TTY cancellation')
    assert.equal(host.cancels, 0)
  } finally { input.end(); await running; await host.close() }
})

test('native assistant commit precedes end and does not repeat streamed text', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  const changes = []
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output,
    onEvent: e => { if (e.type === 'journal' && e.change.type !== 'replace') changes.push(e.change) } })
  try {
    await until(() => text.includes('Attached.'))
    const attempt = host.assistant()
    attempt.text('native live reply')
    attempt.commit()
    await until(() => changes.some(c => c.type === 'assistant-stream' && c.frame.type === 'end'))
    assert.deepEqual(changes.map(c => c.type === 'assistant-stream' ? c.frame.type : c.entry.event.type),
      ['start', 'chunk', 'assistant/message', 'end'])
    assert.equal(text.split('native live reply').length - 1, 1)
  } finally { input.end(); await running; await host.close() }
})

test('assistant reconnect baselines and missed final commits append only unseen text', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  let replacements = 0
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output,
    onEvent: e => { if (e.type === 'journal' && e.change.type === 'replace') replacements++ } })
  try {
    await until(() => text.includes('Attached.'))
    const attempt = host.assistant()
    attempt.text('streamed prefix')
    await until(() => text.includes('streamed prefix'))
    host.drop()
    attempt.text(' restored middle')
    await until(() => replacements >= 2 && text.includes('restored middle'))
    assert.equal(text.split('streamed prefix').length - 1, 1)
    host.drop()
    attempt.text(' committed suffix')
    attempt.commit()
    await until(() => replacements >= 3 && text.includes('committed suffix'))
    for (const part of ['streamed prefix', 'restored middle', 'committed suffix']) {
      assert.equal(text.split(part).length - 1, 1, part)
    }
    assert.ok(text.indexOf('streamed prefix') < text.indexOf('restored middle'))
    assert.ok(text.indexOf('restored middle') < text.indexOf('committed suffix'))
  } finally { input.end(); await running; await host.close() }
})

test('invalid URL and failed authentication have secret-safe errors', { timeout: 10000 }, async () => {
  await assert.rejects(connectTerminal({ url: 'invalid fixture-secret', cwd: '/fixture' }), error => error.code === 'input' && !error.stack.includes('fixture-secret'))
  const host = await fixture()
  try {
    await assert.rejects(connectTerminal({ url: host.url.replace('fixture-secret', 'bad-secret'), cwd: '/fixture' }), error => error.code === 'connection' && !error.stack.includes('secret'))
  } finally { await host.close() }
})

test('Host cancellation withdraws a pending question; quit disposes the client without a Host cancel', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.'))
    host.question('user-questions/request', 'cancel-question', { questions: [{ id: 'first', question: 'Will be cancelled' }] })
    await until(() => text.includes('Will be cancelled'))
    host.cancelQuestion('cancel-question')
    host.question('approval/request', 'remaining-approval', { toolName: 'fixture', reason: 'Still pending' })
    await until(() => text.includes('Still pending'))
    input.write('/quit\n')
    await running
    assert.equal(host.cancels, 0)
    assert.equal(host.replies.length, 0)
  } finally { input.end(); await running; await host.close() }
})

test('a prompt typed immediately after /new reaches the new Host session', { timeout: 10000 }, async () => {
  const host = await fixture()
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', data => { text += data.toString() })
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared', input, output })
  try {
    await until(() => text.includes('Attached.'))
    input.write('/new\nnew conversation\n')
    await until(() => host.calls.some(c => c.method === 'session/prompt'))
    assert.match(host.calls.find(c => c.method === 'session/prompt').args.request.sessionId, /^new-/)
    input.write('/quit\n')
    await running
  } finally { input.end(); await running; await host.close() }
})

function richView(select = () => undefined) {
  let onLine, onClose, text = '', clears = 0, closes = 0
  const choices = []
  return {
    get text() { return text }, get clears() { return clears }, get closes() { return closes },
    get ready() { return typeof onLine === 'function' && typeof onClose === 'function' },
    choices,
    submit(text) { assert.equal(typeof onLine, 'function', 'rich view must receive the native input handler'); onLine(text) },
    disconnect() { assert.equal(typeof onClose, 'function'); onClose() },
    view: {
      write(value) { text += value }, prompt() {},
      onLine(listener) { onLine = listener }, onClose(listener) { onClose = listener },
      close() { closes++ }, clear() { text = ''; clears++ },
      status() {},
      async choose(title, items) {
        choices.push(title)
        return select(items, title)
      },
    },
  }
}

async function richSession(host, view, browserSignIn) {
  const lifetime = new AbortController()
  const input = new PassThrough()
  const output = new PassThrough()
  const running = runTerminal({ url: host.url, cwd: '/fixture', sessionId: 'shared',
    view: view.view, browserSignIn, signal: lifetime.signal, input, output })
  // Attach a rejection handler before waiting for the first native journal.
  void running.catch(() => {})
  const close = async () => { lifetime.abort(); input.end(); await running }
  try {
    await until(() => host.calls.some(call => call.method === 'commands/execute' && call.args.line === recoveryCommand))
    assert.equal(view.ready, true, 'runTerminal must use the rich view without requiring model options')
    await until(() => view.text.includes('Attached.'))
    return { running, close }
  } catch (error) { await close(); throw error }
}

test('rich TUI opens without a model and its picker selects the same native Host session', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView(items => items.find(item => /Fixture model|fixture\/model/.test(item.label))?.value)
  let terminal
  try {
    terminal = await richSession(host, view)
    assert.equal(host.sessions.size, 1)
    assert.ok(!host.calls.some(call => ['session/prompt', 'session/selectModel', 'session/modelCatalog'].includes(call.method)))
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
    view.submit('/model')
    await until(() => host.calls.some(call => call.method === 'session/selectModel'))
    const picked = host.calls.find(call => call.method === 'session/selectModel').args.request
    assert.deepEqual(picked, { sessionId: 'shared', provider: 'fixture', model: 'model' })
    assert.equal(view.choices.length, 1)
    assert.equal(host.calls.filter(call => call.method === 'session/modelCatalog').length, 1)
    view.submit('/model fixture model low')
    await until(() => host.calls.filter(call => call.method === 'session/selectModel').length === 2)
    assert.deepEqual(host.calls.filter(call => call.method === 'session/selectModel')[1].args.request,
      { sessionId: 'shared', provider: 'fixture', model: 'model', reasoningEffort: 'low' })
    assert.ok(!host.calls.some(call => call.method === 'session/prompt'))
  } finally { await terminal?.close(); await host.close() }
})

for (const empty of [false, true]) test(`rich TUI cancelled or empty model picker stays model-free (empty=${empty})`, { timeout: 10000 }, async () => {
  const host = await fixture({ ...(empty ? { catalog: { ...fixtureCatalog, groups: [], routableProviders: [] } } : {}) })
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    view.submit('/model')
    await until(() => host.calls.some(call => call.method === 'session/modelCatalog'))
    view.submit('/help')
    await until(() => view.text.includes('/workspaces'))
    assert.ok(!host.calls.some(call => call.method === 'session/selectModel' || call.method === 'session/prompt'))
    assert.equal(host.cancels, 0)
  } finally { await terminal?.close(); await host.close() }
})

for (const succeeds of [false, true]) test(`rich TUI session picker preserves its view until native selection commits (success=${succeeds})`, { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView(items => items.find(item => /next/.test(item.label))?.value)
  let terminal
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    host.sessionOpenings.set('next', 'hold')
    terminal = await richSession(host, view)
    const before = view.clears
    view.submit('/sessions')
    await until(() => host.activeStreams('session/follow').some(stream => stream.payload.args.request.address.sessionId === 'next'))
    assert.equal(view.clears, before, 'a candidate must not clear the current rich transcript')
    assert.ok(view.text.includes('Attached.'))
    if (succeeds) {
      host.openSession('next')
      await until(() => view.clears > before)
      assert.ok(view.text.includes('next'))
    } else {
      host.failSession('next')
      await until(() => !host.activeStreams('session/follow').some(stream => stream.payload.args.request.address.sessionId === 'next'))
      assert.equal(view.clears, before)
      assert.ok(view.text.includes('Attached.'))
    }
    view.submit('after the picker')
    await until(() => host.calls.some(call => call.method === 'session/prompt'))
    assert.equal(host.calls.find(call => call.method === 'session/prompt').args.request.sessionId,
      succeeds ? 'next' : 'shared')
  } finally { host.openSession('next'); await terminal?.close(); await host.close() }
})

test('rich TUI Check uses exact entered paths and keeps ARTEX stack actions explicit', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView(items => items.find(item => /Check Sandbox/.test(item.label))?.value)
  let terminal
  try {
    terminal = await richSession(host, view)
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
    view.submit('/sandbox')
    await until(() => view.text.includes('Repository path'))
    view.submit('/private/tmp/fixture repo λ')
    await until(() => view.text.includes('Manifest path'))
    view.submit('/private/tmp/fixture repo λ/manifest exact.yml')
    await until(() => view.text.includes('Finding path'))
    view.submit('/private/tmp/fixture repo λ/finding exact.yml')
    const checks = () => host.calls.filter(call => call.method === 'commands/execute' && call.args.line !== recoveryCommand)
    await until(() => checks().length === 1)
    assert.equal(checks()[0].args.agentId, 'shared')
    assert.deepEqual(JSON.parse(checks()[0].args.line.slice('/patchcage '.length)), {
      action: 'check', repo: '/private/tmp/fixture repo λ',
      manifest: '/private/tmp/fixture repo λ/manifest exact.yml', finding: '/private/tmp/fixture repo λ/finding exact.yml',
    })
    for (const operation of ['status', 'start', 'stop']) view.submit(`/artex ${operation}`)
    await until(() => checks().length === 4)
    assert.deepEqual(checks().slice(1).map(call => JSON.parse(call.args.line.slice('/patchcage '.length))),
      ['status', 'start', 'stop'].map(operation => ({ action: 'artex', operation })))
    assert.ok(!host.calls.some(call => call.method === 'session/prompt' || call.method === 'session/selectModel' || call.method === 'session/modelCatalog'))
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI answers native interactions and closing it leaves Host jobs running', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    const job = { id: 'artex-rich', kind: 'artex', label: 'Still running', owner: 'shared',
      status: 'running', startedAt: 0, output: { earliest: 0, total: 0 } }
    host.setJobs('shared', [job])
    host.question('approval/request', 'rich-approval', { toolName: 'fixture', reason: 'Approve rich operation?' })
    await until(() => view.text.includes('Approve rich operation?'))
    view.submit('y')
    await until(() => view.text.includes('Enter one of the displayed answers.'))
    assert.equal(host.replies.length, 0)
    view.submit('yes')
    await until(() => host.replies.some(reply => reply.eventId === 'rich-approval'))
    assert.equal(host.replies.find(reply => reply.eventId === 'rich-approval').outcome.value, 'allowed-once')
    host.question('user-questions/request', 'rich-question', { questions: [{ id: 'choice',
      question: 'Continue rich question?', options: [{ label: 'yes' }, { label: 'no' }] }] })
    await until(() => view.text.includes('Continue rich question?'))
    view.submit('no')
    await until(() => host.replies.some(reply => reply.eventId === 'rich-question'))
    assert.deepEqual(host.replies.find(reply => reply.eventId === 'rich-question').outcome.value,
      { answers: [{ id: 'choice', selected: ['no'] }] })
    view.disconnect()
    await terminal.running
    assert.ok(view.closes > 0)
    assert.equal(host.jobRows.get('shared')[0].status, 'running')
    assert.equal(host.cancels, 0)
    assert.ok(!host.calls.some(call => call.method === 'job/kill'))
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI /cancel withdraws its Sandbox form without cancelling the Host', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    view.submit('/sandbox check')
    await until(() => view.text.includes('Repository path'))
    view.submit('/cancel')
    view.submit('/help')
    await until(() => view.text.includes('/workspaces'))
    view.submit('continue this shared conversation')
    await until(() => host.calls.some(call => call.method === 'session/prompt'))
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
    assert.equal(host.cancels, 0)
    assert.equal(host.calls.find(call => call.method === 'session/prompt').args.request.sessionId, 'shared')
    assert.equal(host.calls.find(call => call.method === 'session/prompt').args.request.content[0].text,
      'continue this shared conversation')
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI Sandbox Run requires a model without starting a repair or provider prompt', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    view.submit('/sandbox run')
    view.submit('/help')
    await until(() => view.text.includes('/workspaces'))
    assert.match(view.text, /Select a model with \/model before running a repair/)
    assert.ok(!view.text.includes('Repository path'))
    assert.equal(view.closes, 0)
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
    assert.ok(!host.calls.some(call => ['session/prompt', 'session/selectModel', 'session/modelCatalog'].includes(call.method)))
    assert.equal(host.cancels, 0)
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI stale reconnect baseline preserves the displayed repair model', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  let terminal
  try {
    host.setProjections({ asOfSeq: 1, values: { modelSelection: {
      next: { provider: 'fixture', model: 'old' }, lastUsed: null,
    } } })
    terminal = await richSession(host, view)
    host.projection('modelSelection', { next: { provider: 'fixture', model: 'new' }, lastUsed: null }, 2)
    await until(() => view.text.includes('Model: fixture/new'))
    host.setProjections({ asOfSeq: 1, values: { modelSelection: {
      next: { provider: 'fixture', model: 'old' }, lastUsed: null,
    } } })
    const before = view.text.split('(host snapshot)').length
    host.drop()
    await until(() => view.text.split('(host snapshot)').length > before)
    view.submit('/sandbox run')
    await until(() => view.text.includes('Repository path'))
    view.submit('/tmp/fixture')
    await until(() => view.text.includes('Manifest path'))
    view.submit('manifest.yml')
    await until(() => view.text.includes('Finding path'))
    view.submit('finding.yml')
    const calls = () => host.calls.filter(call => call.method === 'commands/execute' && call.args.line !== recoveryCommand)
    await until(() => calls().length === 1)
    assert.equal(view.text.split('Model: fixture/old').length - 1, 1)
    assert.equal(JSON.parse(calls()[0].args.line.slice('/patchcage '.length)).model_id, 'new',
      'repair must use the model still shown in the TUI')
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI /cancel during Sandbox preparation prevents late form activation', { timeout: 10000 }, async () => {
  let release
  const barrier = new Promise(resolve => { release = resolve })
  let hold = false
  const host = await fixture({ beforeList: () => hold ? barrier : undefined })
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    const before = host.calls.filter(call => call.method === 'session/list').length
    hold = true
    view.submit('/sandbox check')
    await until(() => host.calls.filter(call => call.method === 'session/list').length > before)
    view.submit('/cancel')
    release()
    view.submit('/help')
    await until(() => view.text.includes('/workspaces') || view.text.includes('Repository path'))
    assert.equal(host.cancels, 0, 'pending local input must not cancel the Host')
    assert.ok(!view.text.includes('Repository path'), 'cancel must prevent late form activation')
    assert.ok(view.text.includes('/workspaces'))
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
  } finally { release(); await terminal?.close(); await host.close() }
})

test('rich TUI Sandbox relative repository paths use the resumed session directory', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  let terminal
  const repo = '/private/tmp/resumed repo λ'
  try {
    host.sessions.set('next', { records: [], cwd: repo, updatedAt: 2 })
    terminal = await richSession(host, view)
    view.submit('/resume next')
    await until(() => view.text.includes('Session next (host snapshot)'))
    view.submit('/sandbox check')
    await until(() => view.text.includes('Repository path'))
    view.submit('.')
    await until(() => view.text.includes('Manifest path'))
    view.submit('manifest exact.yml')
    await until(() => view.text.includes('Finding path'))
    view.submit('finding exact.yml')
    const calls = () => host.calls.filter(call => call.method === 'commands/execute' && call.args.line !== recoveryCommand)
    await until(() => calls().length === 1)
    assert.equal(calls()[0].args.agentId, 'next')
    assert.deepEqual(JSON.parse(calls()[0].args.line.slice('/patchcage '.length)), {
      action: 'check', repo, manifest: `${repo}/manifest exact.yml`, finding: `${repo}/finding exact.yml`,
    })
  } finally { await terminal?.close(); await host.close() }
})

test('rich TUI /cancel aborts a submitted Sandbox command without cancelling the Host', { timeout: 10000 }, async () => {
  let release, disconnected = false
  const barrier = new Promise(resolve => { release = () => resolve({ kind: 'success', text: 'late Sandbox result' }) })
  const host = await fixture({ command: async (_args, response) => {
    response.once('close', () => { disconnected = true })
    return barrier
  } })
  const view = richView()
  let terminal
  try {
    terminal = await richSession(host, view)
    view.submit('/sandbox check')
    await until(() => view.text.includes('Repository path'))
    view.submit('/tmp/fixture')
    await until(() => view.text.includes('Manifest path'))
    view.submit('manifest.yml')
    await until(() => view.text.includes('Finding path'))
    view.submit('finding.yml')
    const commands = () => host.calls.filter(call => call.method === 'commands/execute' && call.args.line !== recoveryCommand)
    await until(() => commands().length === 1)
    view.submit('/cancel')
    view.submit('/help')
    await until(() => disconnected && view.text.includes('/workspaces'))
    assert.ok(view.text.includes('Sandbox cancellation requested.'))
    assert.equal(host.cancels, 0)
    assert.equal(commands().length, 1)
    release()
    view.submit('/jobs')
    await until(() => view.text.includes('No visible host jobs.'))
    assert.ok(!view.text.includes('late Sandbox result'))
  } finally { release(); await terminal?.close(); await host.close() }
})

test('bare shared terminal launch creates browser-usable workspace membership without a model', { timeout: 10000 }, async () => {
  const host = await fixture()
  let terminal
  try {
    terminal = await connectTerminal({ url: host.url, cwd: '/fixture' })
    const first = terminal.sessionId
    const workspaceCall = host.calls.find(call => call.method === 'workspace/create')
    assert.ok(workspaceCall, 'Register or resolve the current directory through native workspace.create')
    assert.deepEqual(workspaceCall.args.request, { path: '/fixture' })
    const workspace = [...host.workspaces.values()][0]
    assert.deepEqual(host.calls.find(call => call.method === 'session/create').args.request,
      { workspaceId: workspace.workspaceId }, 'Create the native Session through its Workspace, without a separate cwd')
    assert.ok(workspace.sessionIds.includes(first), 'The browser Workspace view must own the same Session')
    assert.equal(host.sessions.get(first).cwd, '/fixture')
    const second = await terminal.newSession()
    assert.notEqual(second, first)
    assert.equal(host.workspaces.size, 1, 'Repeated new chats resolve the same native Workspace')
    assert.deepEqual(workspace.sessionIds, [first, second])
    assert.deepEqual(host.calls.filter(call => ['workspace/create', 'session/create'].includes(call.method)).map(call => call.method),
      ['workspace/create', 'session/create', 'workspace/create', 'session/create'])
    assert.ok(!host.calls.some(call => ['session/modelCatalog', 'session/selectModel', 'session/prompt'].includes(call.method)))
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line),
      [recoveryCommand, recoveryCommand])
  } finally { await terminal?.dispose(); await host.close() }
})

test('rich TUI startup and /browser show safe links to the shared chat without native commands', { timeout: 10000 }, async () => {
  const host = await fixture()
  const view = richView()
  const signIn = 'file:///tmp/patchcage-first-visit.html'
  let terminal
  try {
    host.sessions.set('next', { records: [], cwd: '/fixture', updatedAt: 2 })
    terminal = await richSession(host, view, signIn)
    const firstVisit = new URL(host.url)
    firstVisit.hash = 'patchcageSession=shared'
    const expected = new URL(firstVisit)
    expected.search = ''
    expected.searchParams.set('patchcage-open', 'shared')
    assert.ok(view.text.includes(`Browser (returning, needs the sign-in cookie): ${expected.href}`))
    assert.ok(view.text.includes(`Browser sign-in shortcut: ${signIn}`))
    assert.ok(!view.text.includes('fixture-secret'), 'The reusable launch token stays out of terminal output')
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line), [recoveryCommand])
    view.submit('/resume next')
    view.submit('/browser')
    const firstVisitNext = new URL(host.url)
    firstVisitNext.hash = 'patchcageSession=next'
    const expectedNext = new URL(firstVisitNext)
    expectedNext.search = ''
    expectedNext.searchParams.set('patchcage-open', 'next')
    await until(() => view.text.includes(`Browser (returning, needs the sign-in cookie): ${expectedNext.href}`))
    assert.ok(view.text.includes(`Browser (returning, needs the sign-in cookie): ${expectedNext.href}`))
    assert.ok(view.text.includes(`Browser sign-in shortcut: ${signIn}`))
    assert.ok(!view.text.includes('fixture-secret'), '/browser must also keep the launch token private')
    assert.deepEqual(host.calls.filter(call => call.method === 'commands/execute').map(call => call.args.line),
      [recoveryCommand, recoveryCommand])
    assert.ok(!host.calls.some(call => ['session/modelCatalog', 'session/selectModel', 'session/prompt'].includes(call.method)))
  } finally { await terminal?.close(); await host.close() }
})
